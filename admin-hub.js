/* NEXORA Admin Hub (admin.html).
 *
 * Security lives in the database (public.nexora_admin_api, reached through the
 * server's /api/rpc endpoint): the three sign-in steps, sessions and step-up
 * confirmation are all checked there. The Admin Hub is for the principal only. This
 * script only drives the screens. The session token is kept in sessionStorage
 * (this tab only, gone when it closes) and every view is built from text nodes,
 * never from HTML strings, so nothing typed into the school's records can run
 * as code here. */
(() => {
  'use strict';

  // Views pass optional parts as `cond ? node : null`. Native append() would
  // write those as the text "null"; on this page it skips empty parts and
  // flattens lists instead.
  for (const proto of [Element.prototype, DocumentFragment.prototype]) {
    const native = proto.append;
    proto.append = function (...nodes) {
      return native.apply(this, nodes.flat(Infinity).filter(node => node !== null && node !== undefined && node !== false));
    };
  }

  const API = (typeof NEXORA_API_URL === 'string' && NEXORA_API_URL) || '';
  // The server takes requests of up to 1 MB; a file grows by a third as base64.
  const MAX_FILE_BYTES = 700 * 1024;
  const STORE = 'nexora-admin-session';
  const $ = id => document.getElementById(id);
  let session = null;

  // ================================================================ DOM helpers
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [key, value] of Object.entries(attrs)) {
        if (value === null || value === undefined || value === false) continue;
        if (key === 'class') el.className = value;
        else if (key === 'text') el.textContent = value;
        else if (key === 'dataset') Object.assign(el.dataset, value);
        else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
        else if (key === 'value') el.value = value;
        else if (key === 'checked' || key === 'disabled' || key === 'selected' || key === 'hidden' || key === 'required' || key === 'multiple') el[key] = Boolean(value);
        else el.setAttribute(key, value === true ? '' : String(value));
      }
    }
    append(el, children);
    return el;
  }
  function append(el, children) {
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false) continue;
      el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return el;
  }
  const clear = el => { el.replaceChildren(); return el; };
  const debounce = (fn, ms = 250) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

  const pad = n => String(n).padStart(2, '0');
  const toDate = value => (value ? new Date(value) : null);
  const fmtDate = value => {
    if (!value) return '—';
    const d = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(value + 'T00:00:00') : new Date(value);
    return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  };
  const fmtDateTime = value => {
    const d = toDate(value);
    return !d || Number.isNaN(d.getTime()) ? '—' : d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  };
  const fmtTime = value => {
    const d = toDate(value);
    return !d || Number.isNaN(d.getTime()) ? '—' : d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  };
  const ago = value => {
    const d = toDate(value);
    if (!d) return 'never';
    const s = Math.round((Date.now() - d.getTime()) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    if (s < 86400 * 30) return Math.round(s / 86400) + ' d ago';
    return fmtDate(value);
  };
  const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const daysAgo = n => { const d = new Date(); d.setDate(d.getDate() - n); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const localInput = value => { const d = toDate(value); return !d ? '' : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  const bytes = n => (n == null ? '' : n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(0) + ' KB' : (n / 1048576).toFixed(1) + ' MB');
  const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 + '%' : '—');
  const badge = (label, tone = 'muted') => h('span', { class: 'badge tone-' + tone }, label);

  function toast(message, tone) {
    const el = h('div', { class: 'toast', 'data-tone': tone || null, role: tone === 'error' ? 'alert' : 'status' }, message);
    $('toasts').append(el);
    setTimeout(() => el.remove(), tone === 'error' ? 6000 : 3500);
  }

  // ================================================================ API
  class ApiError extends Error {
    constructor(message, code, status) { super(message); this.code = code; this.status = status; }
  }

  async function api(name, body = {}, { stepUpRetry = true } = {}) {
    let response;
    try {
      response = await fetch(API + '/api/rpc/nexora_admin_api', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_action: name, p_token: session?.token || null, p_body: body }),
        cache: 'no-store',
        credentials: 'omit',
      });
    } catch (_) {
      throw new ApiError('Could not reach the NEXORA server. Check the connection and try again.', 'network', 0);
    }
    let data = null;
    try { data = await response.json(); } catch (_) {}
    const result = response.ok ? data?.data : null;
    if (response.ok && result && !result.error) return result;
    const error = result?.error || data?.error || {};
    const message = typeof error === 'string' ? error : error.message;
    const failure = new ApiError(
      response.status === 404 && !result ? 'The Admin Hub is not installed on the database yet. Ask the system administrator to run the database update.' : message || 'The request failed.',
      error.code || '', response.status);
    if (['admin_session_required', 'admin_session_expired'].includes(failure.code) && session) {
      endLocalSession(failure.message);
      failure.handled = true;
    } else if (failure.code === 'step_up_required' && stepUpRetry) {
      if (await requestStepUp()) return api(name, body, { stepUpRetry: false });
      failure.handled = true;
      failure.message = 'Cancelled.';
    }
    throw failure;
  }

  // Passwords and teacher access codes are bcrypt-hashed here (vendor/bcrypt.js);
  // only the hash is sent, so the existing server's sign-in accepts them.
  async function bcryptHash(text) {
    if (!window.bcrypt?.hash) throw new Error('The password tool did not load. Reload the page and try again.');
    return window.bcrypt.hash(text, 10);
  }
  // A random code in groups, e.g. TCH-7KQ2-M9XD (no 0/O or 1/I to misread).
  function randomCode(prefix, groups, size) {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = crypto.getRandomValues(new Uint8Array(groups * size));
    const parts = [];
    for (let g = 0; g < groups; g++) parts.push([...bytes.slice(g * size, (g + 1) * size)].map(b => alphabet[b % 32]).join(''));
    return [prefix, ...parts].filter(Boolean).join('-');
  }
  const checkPassword = password => {
    if (password.length < 10 || password.length > 72) throw new Error('Password must be between 10 and 72 characters.');
    return password;
  };

  // Shows an error unless the session handler already took care of it.
  const report = error => { if (!error?.handled) toast(error?.message || 'Something went wrong.', 'error'); };

  // ================================================================ dialogs
  function closeOnBackdrop(dialog) {
    dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
  }
  ['formDialog', 'confirmDialog', 'codesDialog'].forEach(id => closeOnBackdrop($(id)));

  function confirmAction(text, { title = 'Are you sure?', confirm = 'Confirm', danger = false } = {}) {
    return new Promise(resolve => {
      const dialog = $('confirmDialog');
      $('confirmTitle').textContent = title;
      $('confirmText').textContent = text;
      const yes = $('confirmYes');
      yes.textContent = confirm;
      yes.className = 'btn ' + (danger ? 'btn-danger' : 'btn-primary');
      let done = false;
      const finish = value => { if (done) return; done = true; dialog.close(); resolve(value); };
      yes.onclick = () => finish(true);
      $('confirmNo').onclick = () => finish(false);
      dialog.onclose = () => finish(false);
      dialog.showModal();
    });
  }

  let stepUpWaiter = null;
  function requestStepUp() {
    if (stepUpWaiter) return stepUpWaiter;
    stepUpWaiter = new Promise(resolve => {
      const dialog = $('stepUpDialog');
      const input = $('stepUpInput');
      const error = $('stepUpError');
      input.value = '';
      error.textContent = '';
      let done = false;
      const finish = value => { if (done) return; done = true; dialog.close(); stepUpWaiter = null; resolve(value); };
      $('stepUpCancel').onclick = () => finish(false);
      dialog.oncancel = () => finish(false);
      $('stepUpForm').onsubmit = async event => {
        event.preventDefault();
        const button = $('stepUpButton');
        button.disabled = true;
        error.textContent = '';
        try {
          await api('step-up', { secret_code: input.value }, { stepUpRetry: false });
          finish(true);
        } catch (failure) {
          if (failure.handled) { finish(false); return; }
          error.textContent = failure.message;
          input.select();
        } finally {
          button.disabled = false;
        }
      };
      dialog.showModal();
      input.focus();
    });
    return stepUpWaiter;
  }

  function showCodes(title, pairs) {
    $('codesTitle').textContent = title;
    clear($('codesList')).append(...pairs.map(([label, value]) => h('div', { class: 'code-row' }, h('span', null, label), h('code', null, value))));
    $('codesCopy').onclick = async () => {
      try { await navigator.clipboard.writeText(pairs.map(([l, v]) => `${l}: ${v}`).join('\n')); toast('Copied.'); } catch (_) { toast('Select the codes and copy them by hand.', 'error'); }
    };
    $('codesDone').onclick = () => $('codesDialog').close();
    $('codesDialog').showModal();
  }

  // A form in the shared dialog. build(body) adds the fields; submit(form) does
  // the work and returns true to close. Errors stay in the dialog.
  function formDialog({ title, build, submit, submitLabel = 'Save', wide = false, extraButtons = [] }) {
    const dialog = $('formDialog');
    dialog.classList.toggle('wide', wide);
    $('formDialogTitle').textContent = title;
    const body = clear($('formDialogBody'));
    const error = $('formDialogError');
    error.textContent = '';
    build(body);
    const foot = clear($('formDialogFoot'));
    const save = submit ? h('button', { class: 'btn btn-primary', type: 'submit' }, submitLabel) : null;
    foot.append(...extraButtons, h('button', { class: 'btn', type: 'button', onclick: () => dialog.close() }, submit ? 'Cancel' : 'Close'), save);
    dialog.querySelector('[data-close]').onclick = () => dialog.close();
    $('formDialogForm').onsubmit = async event => {
      event.preventDefault();
      if (!submit) return;
      error.textContent = '';
      save.disabled = true;
      try {
        if (await submit($('formDialogForm'))) dialog.close();
      } catch (failure) {
        if (!failure.handled) error.textContent = failure.message;
        else if (failure.message === 'Cancelled.') error.textContent = '';
      } finally {
        save.disabled = false;
      }
    };
    if (!dialog.open) dialog.showModal();
    const first = body.querySelector('input:not([type=checkbox]):not([type=hidden]), textarea, select');
    if (first && !matchMedia('(pointer: coarse)').matches) first.focus();
    return dialog;
  }

  // Form field builders
  const field = (label, control, hint) => h('label', { class: 'field' }, h('span', null, label), control, hint ? h('span', { class: 'field-hint' }, hint) : null);
  const input = (name, value, attrs = {}) => h('input', { name, value: value ?? '', ...attrs });
  const textarea = (name, value, attrs = {}) => { const t = h('textarea', { name, ...attrs }); t.value = value ?? ''; return t; };
  const select = (name, options, value, attrs = {}) => h('select', { name, ...attrs },
    options.map(o => (typeof o === 'string' ? [o, o] : o)).map(([v, l]) => h('option', { value: v, selected: String(v) === String(value ?? '') }, l)));
  const checkbox = (name, label, checked, hint) => h('label', { class: 'check' }, h('input', { type: 'checkbox', name, checked }), h('span', null, label, hint ? h('small', null, hint) : null));
  const val = (form, name) => form.elements[name]?.value?.trim() ?? '';
  const checked = (form, name) => Boolean(form.elements[name]?.checked);
  const checkedValues = (form, name) => [...form.querySelectorAll(`input[name="${name}"]:checked`)].map(i => i.value);
  const AUDIENCES = [['students', 'Student portal'], ['teachers', 'Teacher portal'], ['parents', 'Parent portal']];
  const audienceBoxes = (current = ['students']) => h('div', { class: 'check-grid' },
    AUDIENCES.map(([v, l]) => h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'audience', value: v, checked: current.includes(v) }), l)));

  // ================================================================ tables and CSV
  // columns: [{ label, key, render(row), cls, first }]
  function table(columns, rows, { empty = 'Nothing here yet.', rowClass, onRow } = {}) {
    if (!rows.length) return h('p', { class: 'empty' }, empty);
    return h('div', { class: 'table-wrap' }, h('table', { class: 'rtable' },
      h('thead', null, h('tr', null, columns.map(c => h('th', { class: c.cls || null }, c.label)))),
      h('tbody', null, rows.map(row => h('tr', {
        class: [rowClass?.(row), onRow ? 'clickable' : ''].filter(Boolean).join(' ') || null,
        onclick: onRow ? event => { if (!event.target.closest('button, a, input, select, label')) onRow(row); } : null,
      }, columns.map((c, i) => h('td', { class: [c.cls, i === 0 || c.first ? 'cell-first' : ''].filter(Boolean).join(' ') || null, 'data-label': c.label },
        c.render ? c.render(row) : (row[c.key] ?? '—'))))))));
  }
  const cellMain = (main, sub) => [h('span', { class: 'cell-main' }, main), sub ? h('span', { class: 'cell-sub' }, sub) : null];

  function csvDownload(fileName, rows, columns) {
    const cols = columns || Object.keys(rows[0] || {});
    const escape = value => {
      let s = value === null || value === undefined ? '' : Array.isArray(value) ? value.join('; ') : typeof value === 'object' ? JSON.stringify(value) : String(value);
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // no formulas when opened in a spreadsheet
      return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const text = '﻿' + [cols.join(','), ...rows.map(r => cols.map(c => escape(r[c])).join(','))].join('\r\n');
    saveBlob(new Blob([text], { type: 'text/csv;charset=utf-8' }), fileName);
  }
  function saveBlob(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: fileName });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
  function parseCsv(text) {
    const rows = [];
    let row = [], cell = '', quoted = false;
    const s = text.replace(/^﻿/, '');
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (quoted) {
        if (ch === '"' && s[i + 1] === '"') { cell += '"'; i++; }
        else if (ch === '"') quoted = false;
        else cell += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',') { row.push(cell); cell = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && s[i + 1] === '\n') i++;
        row.push(cell); cell = '';
        if (row.some(c => c.trim())) rows.push(row);
        row = [];
      } else cell += ch;
    }
    row.push(cell);
    if (row.some(c => c.trim())) rows.push(row);
    if (!rows.length) return [];
    const head = rows[0].map(c => c.trim().toLowerCase().replace(/\s+/g, '_'));
    return rows.slice(1).map(r => Object.fromEntries(head.map((k, i) => [k, (r[i] || '').trim()])));
  }
  const readFileBase64 = file => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(new Error('The file could not be read.'));
    reader.readAsDataURL(file);
  });

  // ================================================================ charts
  const css = name => getComputedStyle(document.body).getPropertyValue(name).trim();
  const charts = new Set();
  // series: [{ values, color: '--chart-1', label }]
  function barChart(labels, series, { suffix = '', max = null } = {}) {
    const canvas = h('canvas', { role: 'img', 'aria-label': series.map(s => s.label).join(', ') + ' chart' });
    const wrap = h('div', { class: 'bar-chart' }, canvas);
    const draw = () => {
      if (!canvas.isConnected) { charts.delete(draw); return; }
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(rect.width * dpr);
      canvas.height = Math.round(rect.height * dpr);
      const ctx = canvas.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const w = rect.width, hgt = rect.height;
      ctx.clearRect(0, 0, w, hgt);
      ctx.font = '11px ' + (css('--font') || 'system-ui');
      const text = css('--text-3') || '#888';
      if (!labels.length) { ctx.fillStyle = text; ctx.textAlign = 'center'; ctx.fillText('No data for this period', w / 2, hgt / 2); return; }
      const top = Math.max(1, max ?? Math.max(...series.flatMap(s => s.values)));
      const left = 38, right = 6, padTop = 10, bottom = 22, plotH = hgt - padTop - bottom;
      ctx.textAlign = 'right';
      for (let i = 0; i <= 4; i++) {
        const y = Math.round(padTop + plotH * i / 4) + .5;
        ctx.strokeStyle = css('--line'); ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(w - right, y); ctx.stroke();
        ctx.fillStyle = text; ctx.fillText(Math.round(top * (1 - i / 4)) + suffix, left - 6, y + 4);
      }
      const slot = (w - left - right) / labels.length;
      const groupW = Math.min(44, slot * .7);
      const barW = groupW / series.length;
      const step = Math.ceil(ctx.measureText('00-00').width / Math.max(1, slot - 4));
      labels.forEach((label, i) => {
        const x0 = left + i * slot + (slot - groupW) / 2;
        series.forEach((s, k) => {
          const v = s.values[i] || 0;
          const bh = plotH * v / top;
          ctx.fillStyle = css(s.color) || '#888';
          ctx.fillRect(x0 + k * barW, padTop + plotH - Math.max(v ? 2 : 0, bh), Math.max(1, barW - 1), Math.max(v ? 2 : 0, bh));
        });
        if (i % step === 0) { ctx.fillStyle = text; ctx.textAlign = 'center'; ctx.fillText(label, x0 + groupW / 2, hgt - 6); }
      });
    };
    charts.add(draw);
    requestAnimationFrame(draw);
    const legend = series.length > 1 ? h('div', { class: 'legend' }, series.map(s => h('span', null, h('i', { style: `background:var(${s.color})` }), s.label))) : null;
    return h('div', null, wrap, legend);
  }
  const redrawCharts = () => charts.forEach(draw => draw());
  window.addEventListener('resize', debounce(redrawCharts, 150));

  // ================================================================ theme
  function applyTheme(mode) {
    try { localStorage.setItem('nexora_admin_theme', mode); } catch (_) {}
    const dark = mode === 'dark' || (mode === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    document.documentElement.setAttribute('data-theme-mode', mode);
    document.querySelectorAll('.theme-switch button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.themeMode === mode)));
    requestAnimationFrame(redrawCharts);
  }
  document.querySelectorAll('.theme-switch button').forEach(b => b.addEventListener('click', () => applyTheme(b.dataset.themeMode)));
  matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
    if (document.documentElement.getAttribute('data-theme-mode') === 'auto') applyTheme('auto');
  });
  applyTheme(document.documentElement.getAttribute('data-theme-mode') || 'auto');

  // ================================================================ sign-in
  const STEPS = {
    1: { title: 'School code', lede: "Enter your school's Admin Hub access code.", label: 'School code', key: 'school_code', type: 'text', cls: 'code-input' },
    2: { title: 'Administrator', lede: 'Enter your personal admin login code.', label: 'Admin login code', key: 'login_code', type: 'text', cls: 'code-input' },
    3: { title: 'Secret code', lede: 'Enter your secret code to open the Admin Hub.', label: 'Secret code', key: 'secret_code', type: 'password', cls: 'code-input secret' },
  };
  let authStep = 1;
  let challenge = null;

  function setAuthStep(step, message = '') {
    authStep = step;
    const s = STEPS[step];
    $('authTitle').textContent = s.title;
    $('authLede').textContent = s.lede;
    $('authLabel').textContent = s.label;
    const field = $('authInput');
    field.value = '';
    field.type = s.type;
    field.className = s.cls;
    field.autocapitalize = s.type === 'password' ? 'off' : 'characters';
    $('authError').textContent = message;
    $('authButton').textContent = step === 3 ? 'Open Admin Hub' : 'Continue';
    $('authRestart').hidden = step === 1;
    document.querySelectorAll('.steps li').forEach(li => {
      const n = Number(li.dataset.step);
      li.dataset.state = n < step ? 'done' : n === step ? 'current' : 'todo';
      if (n === step) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
    });
    field.focus();
  }

  $('authRestart').addEventListener('click', () => { challenge = null; setAuthStep(1); });
  $('authForm').addEventListener('submit', async event => {
    event.preventDefault();
    const value = $('authInput').value.trim();
    if (!value) { $('authError').textContent = 'Enter the code.'; return; }
    const button = $('authButton');
    button.disabled = true;
    $('authError').textContent = '';
    try {
      if (authStep === 1) {
        challenge = (await api('auth-school', { school_code: value })).challenge;
        setAuthStep(2);
      } else if (authStep === 2) {
        await api('auth-login', { challenge, login_code: value });
        setAuthStep(3);
      } else {
        const result = await api('auth-secret', { challenge, secret_code: value });
        challenge = null;
        startSession(result);
      }
    } catch (failure) {
      if (failure.code === 'challenge_expired') { challenge = null; setAuthStep(1, failure.message); }
      else if (failure.code === 'account_locked') { challenge = null; setAuthStep(1, failure.message); }
      else { $('authError').textContent = failure.message; $('authInput').select(); }
    } finally {
      button.disabled = false;
    }
  });

  function saveSession() {
    try { sessionStorage.setItem(STORE, JSON.stringify(session)); } catch (_) {}
  }
  function startSession(result) {
    session = { token: result.token, expires_at: result.expires_at, idle_minutes: result.idle_minutes, admin: result.admin };
    saveSession();
    openApp();
  }
  function endLocalSession(message) {
    session = null;
    try { sessionStorage.removeItem(STORE); } catch (_) {}
    document.querySelectorAll('dialog[open]').forEach(d => d.close());
    $('adminApp').hidden = true;
    $('adminAuth').hidden = false;
    setAuthStep(1, message || '');
  }

  $('signOut').addEventListener('click', async () => {
    try { await api('logout'); } catch (_) {}
    endLocalSession('You have signed out.');
  });

  // Idle timer mirrors the server's: the server decides, this just tidies up.
  let lastActivity = Date.now();
  ['pointerdown', 'keydown', 'scroll', 'touchstart'].forEach(type => window.addEventListener(type, () => { lastActivity = Date.now(); }, { passive: true }));
  setInterval(() => {
    if (!session) return;
    const idleMs = (session.idle_minutes || 30) * 60000;
    if (Date.now() - lastActivity > idleMs || (session.expires_at && Date.now() > session.expires_at)) {
      api('logout').catch(() => {});
      endLocalSession('Your Admin Hub session ended after a period of inactivity.');
    }
  }, 30000);

  // ================================================================ app shell and routing
  const can = perm => session?.admin?.is_primary || session?.admin?.permissions?.includes(perm);

  async function openApp() {
    $('adminAuth').hidden = true;
    $('adminApp').hidden = false;
    const info = await api('session').catch(error => { report(error); return null; });
    if (!session) return;
    if (info) {
      session.admin = info.admin;
      session.idle_minutes = info.idle_minutes;
      session.school = info.school_name;
      saveSession();
    }
    const who = clear($('adminWho'));
    who.append(session.admin.display_name, session.admin.is_primary ? h('span', { class: 'primary-mark', style: 'margin-left:6px' }, 'Primary') : null,
      session.school ? h('span', { style: 'display:block' }, session.school) : null);
    document.querySelectorAll('#aurawaySidebar [data-perm]').forEach(li => { li.hidden = !can(li.dataset.perm); });
    document.querySelectorAll('#aurawaySidebar .nav-label').forEach(label => {
      const list = label.nextElementSibling;
      label.hidden = list && [...list.children].every(li => li.hidden);
    });
    route();
  }

  const VIEWS = {
    dashboard: { title: 'Home', render: viewDashboard },
    students: { title: 'Students', perm: 'students', render: viewStudents },
    teachers: { title: 'Teachers', perm: 'teachers', render: viewTeachers },
    attendance: { title: 'Attendance', perm: 'attendance', render: viewAttendance },
    absentees: { title: 'Attendance', perm: 'attendance', group: 'attendance', render: (view, ctx) => {
      attendanceTab = 'watchlist';
      history.replaceState(null, '', '#attendance');
      return viewAttendance(view, ctx);
    } },
    assignments: { title: 'Assignments', perm: 'students', render: viewAssignments },
    messages: { title: 'Messages', perm: 'notifications', tab: 'Send a message', render: viewNotifications },
    notifications: { title: 'Messages', perm: 'notifications', group: 'messages', render: viewNotifications },
    content: { title: 'Messages', perm: 'content', group: 'messages', tab: 'Announcements & files', render: viewContent },
    reports: { title: 'Reports', perm: 'reports', tab: 'Reports', render: viewReports },
    parents: { title: 'Reports', perm: 'parents', group: 'reports', tab: 'Parent visits', render: viewParents },
    explorer: { title: 'Reports', perm: 'data', group: 'reports', tab: 'All data', render: viewExplorer },
    settings: { title: 'Settings', perm: 'settings', tab: 'School settings', render: viewSettings },
    security: { title: 'Settings', perm: 'security', group: 'settings', tab: 'Security & sign-ins', render: viewSecurity },
  };
  // Pages that share one sidebar link appear as tabs at the top of that page.
  const TABS = { messages: ['messages', 'content'], reports: ['reports', 'parents', 'explorer'], settings: ['settings', 'security'] };
  let renderToken = 0;

  async function route() {
    if (!session) return;
    let name = location.hash.replace('#', '') || 'dashboard';
    if (!VIEWS[name] || (VIEWS[name].perm && !can(VIEWS[name].perm))) name = 'dashboard';
    const viewDef = VIEWS[name];
    const navName = viewDef.group || name;
    document.querySelectorAll('#aurawaySidebar .nav a[href^="#"]').forEach(a => {
      const on = a.getAttribute('href') === '#' + navName;
      a.classList.toggle('active', on);
      if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    document.title = viewDef.title + ' · Admin Hub · NEXORA';
    $('viewTitle').textContent = viewDef.title;
    $('viewSub').textContent = '';
    clear($('viewActions'));
    const view = clear($('view'));
    const tabs = (TABS[navName] || []).filter(v => !VIEWS[v].perm || can(VIEWS[v].perm));
    if (tabs.length > 1) view.append(h('div', { class: 'page-tabs' }, segmented(tabs.map(v => [v, VIEWS[v].tab]), name === 'notifications' ? 'messages' : name, go)));
    view.classList.add('loading');
    charts.clear();
    const token = ++renderToken;
    try {
      await viewDef.render(view, { actions: $('viewActions'), sub: $('viewSub'), isCurrent: () => token === renderToken });
    } catch (failure) {
      if (token !== renderToken) return;
      if (!failure.handled) view.append(h('div', { class: 'error-box', role: 'alert' }, failure.message || 'This section could not be loaded.'),
        h('p', null, h('button', { class: 'btn', type: 'button', onclick: route }, 'Try again')));
    } finally {
      if (token === renderToken) view.classList.remove('loading');
    }
    window.NexoraNav?.close?.();
  }
  window.addEventListener('hashchange', route);
  const go = name => { if (location.hash === '#' + name) route(); else location.hash = name; };
  const actionButton = (label, onclick, primary = false) => h('button', { class: 'btn ' + (primary ? 'btn-primary' : ''), type: 'button', onclick }, label);
  const card = (title, sub, body, actions) => h('section', { class: 'card pane' },
    h('div', { class: 'pane-head' }, h('h2', null, title, sub ? h('span', { class: 'sub' }, sub) : null), actions ? h('div', { class: 'pane-actions' }, actions) : null),
    h('div', { class: 'pane-body' }, body));
  const kpi = (label, value, note, { tone, onclick } = {}) => h('div', { class: 'kpi' + (onclick ? ' clickable' : ''), onclick, role: onclick ? 'button' : null, tabindex: onclick ? 0 : null,
    onkeydown: onclick ? e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onclick(); } } : null },
    h('span', { class: 'kpi-label' }, label), h('span', { class: 'kpi-value' + (tone ? ' ' + tone : '') }, value), note ? h('span', { class: 'kpi-note' }, note) : null);
  const segmented = (options, current, onchange) => h('div', { class: 'segmented', role: 'group' },
    options.map(([value, label]) => h('button', { type: 'button', 'aria-pressed': String(value === current), onclick: () => onchange(value) }, label)));

  // Shared lookups, refreshed when a view needs them.
  let classesCache = null;
  async function classNames() {
    if (!classesCache) {
      const data = await api('class-names').catch(() => null);
      classesCache = data?.classes || [];
    }
    return classesCache;
  }
  const invalidateClasses = () => { classesCache = null; };

  // ================================================================ dashboard
  async function viewDashboard(view, { sub }) {
    const data = await api('dashboard');
    sub.textContent = new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
    const t = data.today;
    const marked = t.present + t.absent + t.leave;
    view.append(
      h('div', { class: 'kpis' },
        kpi('Students', data.counts.students, data.counts.classes + ' classes', { onclick: can('students') ? () => go('students') : null }),
        kpi('Present today', t.present, marked ? pct(t.present, marked) + ' of marked' : 'nothing marked yet', { tone: 'ok', onclick: can('attendance') ? () => go('attendance') : null }),
        kpi('Absent / leave', t.absent + t.leave, t.late + ' late · ' + t.unmarked + ' not marked', { tone: t.absent ? 'bad' : null }),
        kpi('Live announcements', data.counts.live_announcements, 'visible in portals', { onclick: can('content') ? () => go('content') : null })),
      h('div', { class: 'grid-2' },
        card('Attendance this week', 'present and absent per day',
          barChart(data.week.map(d => d.date.slice(5)), [{ values: data.week.map(d => d.present), color: '--chart-2', label: 'Present' }, { values: data.week.map(d => d.absent), color: '--chart-4', label: 'Absent or leave' }])),
        card('Needs attention', data.alerts.length ? data.alerts.length + ' item' + (data.alerts.length > 1 ? 's' : '') : null,
          data.alerts.length ? h('ul', { class: 'alert-list' }, data.alerts.map(a => h('li', { 'data-tone': a.tone }, h('span', null, a.text),
            VIEWS[a.view] && (!VIEWS[a.view].perm || can(VIEWS[a.view].perm)) ? h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => go(a.view) }, 'Open') : null)))
            : h('p', { class: 'empty' }, 'All clear.'))),
      h('div', { class: 'grid-3' },
        card('Recent admin activity', null, data.activity.length ? h('ul', { class: 'feed' }, data.activity.map(a => h('li', null, h('span', null, h('strong', null, a.actor_name || 'System'), ' ', a.summary || a.action), h('span', { class: 'when' }, ago(a.created_at))))) : h('p', { class: 'empty' }, 'No changes yet.')),
        card('Latest RFID taps', null, data.scans.length ? h('ul', { class: 'feed' }, data.scans.map(s => h('li', null, h('span', null, s.student_name || 'Unknown card', s.class_name ? ' · ' + s.class_name : ''), h('span', { class: 'when' }, fmtDateTime(s.scanned_at))))) : h('p', { class: 'empty' }, 'No taps yet.')),
        card('Announcements', null, data.announcements.length ? h('ul', { class: 'feed' }, data.announcements.map(a => h('li', null, h('span', null, a.title), a.published ? badge('Published', 'ok') : badge('Draft')))) : h('p', { class: 'empty' }, 'Nothing published yet.'))),
      card('Quick actions', null, h('div', { class: 'quick' },
        can('notifications') ? actionButton('Send a message', () => go('messages'), true) : null,
        can('content') ? actionButton('New announcement', () => { go('content'); setTimeout(() => editAnnouncement(), 50); }) : null,
        can('teachers') ? actionButton('Add a teacher', () => { go('teachers'); setTimeout(() => editTeacher(), 50); }) : null,
        can('attendance') ? actionButton("Today's attendance", () => { attendanceTab = 'register'; go('attendance'); }) : null,
        can('attendance') ? actionButton("Today's attendance PDF", () => printDayReport(today(), '')) : null,
        can('attendance') ? actionButton('Absentee watchlist', () => { attendanceTab = 'watchlist'; go('attendance'); }) : null,
        can('students') ? actionButton('Who missed assignments', () => go('assignments')) : null)));
  }

  // ================================================================ students
  let studentFilter = { search: '', class_name: '' };
  async function viewStudents(view, { actions, sub, isCurrent }) {
    actions.append(
      actionButton('Export CSV', async () => {
        try { const data = await api('report', { kind: 'students' }); csvDownload('nexora-students.csv', data.rows); } catch (e) { report(e); }
      }));
    const search = input('search', studentFilter.search, { type: 'search', placeholder: 'Search name or ID', 'aria-label': 'Search students' });
    const classSelect = h('select', { 'aria-label': 'Class' });
    const count = h('span', { class: 'count' });
    const results = h('div', { class: 'pane-body flush' });
    view.append(h('section', { class: 'card pane' }, h('div', { class: 'toolbar', style: 'padding-top:14px' }, search, classSelect, count), results));

    const load = async () => {
      results.classList.add('loading');
      try {
        const data = await api('students-list', studentFilter);
        if (!isCurrent()) return;
        classesCache = data.classes.map(c => c.name).filter(Boolean);
        const current = studentFilter.class_name;
        clear(classSelect).append(h('option', { value: '' }, 'All classes'), ...data.classes.filter(c => c.name).map(c => h('option', { value: c.name, selected: c.name === current }, `${c.name} (${c.students})`)));
        count.textContent = data.students.length + ' student' + (data.students.length === 1 ? '' : 's');
        sub.textContent = '';
        clear(results).append(table([
          { label: 'Student', render: s => cellMain(s.student_name, s.student_code) },
          { label: 'Class', render: s => cellMain(s.class_name, [s.grade && 'Grade ' + s.grade, s.division && 'Div ' + s.division].filter(Boolean).join(' · ')) },
          { label: 'RFID card', render: s => s.card_uid ? h('span', { class: 'mono' }, s.card_uid) : badge('No card') },
          { label: 'Portal login', render: s => s.has_login ? badge('Set', 'ok') : badge('Not set', 'warn') },
          { label: '', cls: 'actions', render: s => h('button', { class: 'btn btn-sm', type: 'button', onclick: () => studentDetail(s.id) }, 'Open') },
        ], data.students, { empty: studentFilter.search || studentFilter.class_name ? 'No students match.' : 'No students yet.', onRow: s => studentDetail(s.id) }));
      } catch (e) { report(e); } finally { results.classList.remove('loading'); }
    };
    search.addEventListener('input', debounce(() => { studentFilter.search = search.value.trim(); load(); }));
    classSelect.addEventListener('change', () => { studentFilter.class_name = classSelect.value; load(); });
    reloadCurrent = load;
    await load();
  }
  let reloadCurrent = () => route();

  async function editStudent(existing) {
    const classes = await classNames().catch(() => []);
    const list = h('datalist', { id: 'classOptions' }, classes.map(c => h('option', { value: c })));
    formDialog({
      title: 'Edit ' + existing.student_name,
      wide: true,
      build: body => body.append(
        h('div', { class: 'form-grid' },
          h('div', { class: 'full' }, field('Full name', input('student_name', existing?.student_name, { required: true, maxlength: 120 }))),
          field('Class', input('class_name', existing?.class_name, { required: true, maxlength: 60, list: 'classOptions' }), 'e.g. 8A'), list,
          existing ? field('Student ID', input('code_display', existing.student_code, { disabled: true }), 'The ID is the student login name; it does not change.')
            : field('Student ID (optional)', input('student_code', '', { maxlength: 40, class: 'code-input', placeholder: 'Generated if empty' })),
          field('Grade', input('grade', existing?.grade, { maxlength: 20 })),
          field('Division', input('division', existing?.division, { maxlength: 20 })),
          existing ? null : field('Portal password (optional)', input('password', '', { type: 'password', autocomplete: 'new-password', minlength: 10, maxlength: 72 }), '10 to 72 characters. Can be set later.'),
          existing ? null : field('RFID card UID (optional)', input('card_uid', '', { class: 'code-input', maxlength: 30, placeholder: 'e.g. 39C38E02' })))),
      submit: async form => {
        const payload = {
          id: existing?.id, student_name: val(form, 'student_name'), class_name: val(form, 'class_name'), grade: val(form, 'grade'), division: val(form, 'division'),
          guardian_name: existing?.guardian_name ?? null, guardian_phone: existing?.guardian_phone ?? null, guardian_email: existing?.guardian_email ?? null,
          student_code: existing ? undefined : val(form, 'student_code'), card_uid: existing ? undefined : val(form, 'card_uid'),
        };
        const password = existing ? '' : form.elements.password?.value || '';
        if (password) payload.password_hash = await bcryptHash(checkPassword(password));
        if (!payload.student_name || !payload.class_name) throw new Error('Enter the name and the class.');
        const result = await api('student-save', payload);
        invalidateClasses();
        toast(existing ? 'Student updated.' : `Added ${result.student.student_name} (${result.student.student_code}).`);
        reloadCurrent();
        if (existing) studentDetail(existing.id);
        return true;
      },
    });
  }

  async function studentDetail(id) {
    let data, profile;
    try {
      [data, profile] = await Promise.all([api('student-get', { id }), api('student-profile', { id }).catch(() => null)]);
    } catch (e) { report(e); return; }
    const s = data.student;
    const sum = data.summary;
    formDialog({
      title: s.student_name,
      wide: true,
      build: body => body.append(
        h('div', { class: 'kpis' }, kpi('Class', s.class_name, [s.grade && 'Grade ' + s.grade, s.division && 'Div ' + s.division].filter(Boolean).join(' · ') || s.student_code),
          kpi('Attendance', pct(sum.present, sum.days), `${sum.present} of ${sum.days} days · ${sum.late} late`), kpi('Absent / leave', sum.absent + sum.leave, sum.leave + ' leave')),
        h('div', { class: 'section' }, h('h3', null, 'Details'), h('dl', { class: 'facts', style: 'display:grid;grid-template-columns:auto 1fr;gap:6px 16px;margin:0' },
          [['Student ID', s.student_code], ['Portal login', s.has_login ? 'Password set' : 'No password yet'], ['Added', fmtDate(s.created_at)]]
            .map(([k, v]) => [h('dt', { class: 'muted' }, k), h('dd', { style: 'margin:0;overflow-wrap:anywhere' }, v)]))),
        profile ? studentProfileSections(profile) : null,
        h('div', { class: 'section' }, h('h3', null, 'RFID cards'), data.cards.length ? h('ul', { class: 'feed' }, data.cards.map(c => h('li', null, h('span', { class: 'mono' }, c.card_uid), c.active ? badge('Active', 'ok') : badge('Inactive')))) : h('p', { class: 'empty' }, 'No card.')),
        h('div', { class: 'section' }, h('h3', null, 'Attendance history'), table([
          { label: 'Date', render: r => fmtDate(r.attendance_date) },
          { label: 'Status', render: r => badge(r.status + (r.is_late ? ' · late' : ''), r.status === 'Present' ? (r.is_late ? 'warn' : 'ok') : r.status === 'Leave' ? 'muted' : 'bad') },
          { label: 'How', render: r => r.source === 'rfid' ? 'RFID ' + fmtTime(r.scanned_at) : 'Marked' },
        ], data.attendance.slice(0, 60), { empty: 'No attendance recorded yet.' }))),
      extraButtons: [
        h('button', { class: 'btn', type: 'button', onclick: () => assignCardDialog(s) }, 'Assign card'),
        h('button', { class: 'btn', type: 'button', onclick: () => setPasswordDialog(s) }, 'Set password'),
        h('button', { class: 'btn', type: 'button', onclick: () => editStudent(s) }, 'Edit'),
      ],
    });
  }

  // Marks, assignments and parent requests in the student dialog.
  function studentProfileSections(p) {
    const bySubject = {};
    p.marks.forEach(m => { (bySubject[m.subject] = bySubject[m.subject] || []).push(Number(m.percent) || 0); });
    const subjects = Object.entries(bySubject).map(([subject, list]) => ({ subject, exams: list.length, average: Math.round(list.reduce((a, b) => a + b, 0) / list.length) }))
      .sort((a, b) => a.subject.localeCompare(b.subject));
    const due = p.assignments.filter(a => !a.due_date || a.due_date <= today());
    const done = due.filter(a => a.status === 'Completed').length;
    const late = due.filter(a => a.status !== 'Completed');
    const pr = p.parent_requests || {};
    return [
      h('div', { class: 'kpis' },
        kpi('Assignments done', pct(done, due.length), `${done} of ${due.length} due`, { tone: late.length ? 'bad' : 'ok' }),
        kpi('Average mark', subjects.length ? Math.round(subjects.reduce((a, s) => a + s.average, 0) / subjects.length) + '%' : '—', p.marks.length + ' marks recorded'),
        kpi('Parent visits', pr.last_30_days ?? 0, pr.last ? 'last ' + ago(pr.last) : 'never opened')),
      h('div', { class: 'section' }, h('h3', null, 'Marks by subject'), table([
        { label: 'Subject', key: 'subject' },
        { label: 'Exams', key: 'exams' },
        { label: 'Average', render: r => h('div', { class: 'meter-cell' }, meter(r.average), r.average + '%') },
      ], subjects, { empty: 'No marks recorded yet.' })),
      h('div', { class: 'section' }, h('h3', null, late.length ? `Not completed (${late.length})` : 'Assignments'), table([
        { label: 'Assignment', render: a => cellMain(a.title, a.subject) },
        { label: 'Due', render: a => a.due_date ? fmtDate(a.due_date) : '—' },
        { label: 'Status', render: a => assignmentBadge(a.status) },
      ], late.length ? late.slice(0, 20) : p.assignments.slice(0, 10), { empty: 'No assignments yet.' })),
    ];
  }
  const assignmentBadge = status => status === 'Completed' ? badge('Completed', 'ok') : status === 'Not Completed' ? badge('Not completed', 'bad') : badge('No response', 'warn');
  const meter = (percent, tone) => h('span', { class: 'meter', 'aria-hidden': 'true' },
    h('i', { style: `width:${Math.max(0, Math.min(100, percent))}%`, 'data-tone': tone || (percent >= 75 ? 'ok' : percent >= 50 ? 'warn' : 'bad') }));

  function setPasswordDialog(s) {
    formDialog({
      title: 'Portal password for ' + s.student_name,
      build: body => body.append(h('p', { class: 'note' }, `The student signs in with ID ${s.student_code} and this password. Setting a new one signs them out everywhere.`),
        field('New password', input('password', '', { type: 'password', autocomplete: 'new-password', minlength: 10, maxlength: 72, required: true }), '10 to 72 characters.')),
      submit: async form => {
        const passwordHash = await bcryptHash(checkPassword(form.elements.password.value));
        await api('student-password', { id: s.id, password_hash: passwordHash });
        toast('Password saved. Share it privately with the student.');
        reloadCurrent();
        return true;
      },
    });
  }

  function assignCardDialog(s, presetUid = '') {
    formDialog({
      title: 'Assign an RFID card to ' + s.student_name,
      build: body => body.append(h('p', { class: 'note' }, 'The student\'s other active cards are switched off. A card that belongs to another student is refused.'),
        field('Card UID', input('card_uid', presetUid, { class: 'code-input', required: true, maxlength: 30, placeholder: 'e.g. 39C38E02' }))),
      submit: async form => { await api('card-assign', { student_id: s.id, card_uid: val(form, 'card_uid') }); toast('Card assigned.'); reloadCurrent(); return true; },
    });
  }

  // ================================================================ teachers
  // The principal adds teachers with a login code and a secret code and can
  // always see both here. Teachers sign in at the teacher portal with them.
  const TEACHER_LOGIN_RE = /^[A-Z0-9-]{6,40}$/;
  const TEACHER_SECRET_RE = /^[!-~]{6,60}$/;
  const newTeacherLogin = () => String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
  const newTeacherSecret = () => randomCode('', 2, 4);
  async function copyText(text, done = 'Copied.') {
    try { await navigator.clipboard.writeText(text); toast(done); } catch (_) { toast('Select the text and copy it by hand.', 'error'); }
  }
  const teacherCodesText = t => `NEXORA teacher portal\nName: ${t.full_name}\nLogin code: ${t.login_code}\nSecret code: ${t.access_code || '(not stored: create a new secret code)'}`;
  const codeCell = value => h('span', { class: 'mono code-cell' }, value);

  let teacherSearch = '';
  async function viewTeachers(view, { actions, isCurrent }) {
    actions.append(actionButton('Add teacher', () => editTeacher(), true));
    view.append(h('p', { class: 'note' }, 'Each teacher signs in at the teacher portal with their own login code and secret code. Teachers can take attendance, set assignments, enter marks and add students. Only you can see these codes here.'));
    const stats = h('div', { class: 'kpis' });
    const search = input('search', teacherSearch, { type: 'search', placeholder: 'Search name, code, class or subject', 'aria-label': 'Search teachers' });
    const results = h('div', { class: 'pane-body flush' });
    view.append(stats, h('section', { class: 'card pane' }, h('div', { class: 'toolbar', style: 'padding-top:14px' }, search), results));
    let all = [];
    const render = () => {
      const q = teacherSearch.toLowerCase();
      const rows = !q ? all : all.filter(t => [t.full_name, t.login_code, t.email, t.phone, ...t.subjects, ...t.classes].filter(Boolean).join(' ').toLowerCase().includes(q));
      clear(results).append(table([
        { label: 'Teacher', render: t => cellMain(t.full_name, [t.email, t.phone].filter(Boolean).join(' · ')) },
        { label: 'Login code', render: t => codeCell(t.login_code) },
        { label: 'Secret code', render: t => t.access_code ? codeCell(t.access_code) : badge('Not stored · make a new one', 'warn') },
        { label: 'Classes · subjects', render: t => (t.classes.length || t.subjects.length)
          ? h('div', { class: 'chips' }, t.classes.map(x => h('span', { class: 'chip' }, x)), t.subjects.map(x => h('span', { class: 'chip chip-muted' }, x))) : '—' },
        { label: 'Last sign-in', render: t => t.last_sign_in_at ? ago(t.last_sign_in_at) : 'Never' },
        { label: 'Status', render: t => t.active ? badge('Active', 'ok') : badge('Deactivated', 'bad') },
        { label: '', cls: 'actions', render: t => [
          h('button', { class: 'btn btn-sm', type: 'button', onclick: () => copyText(teacherCodesText(t), 'Codes copied.') }, 'Copy codes'),
          h('button', { class: 'btn btn-sm', type: 'button', onclick: () => editTeacher(t) }, 'Edit'),
          h('button', { class: 'btn btn-sm', type: 'button', onclick: () => resetTeacherCode(t) }, 'New secret code'),
          h('button', { class: 'btn btn-sm', type: 'button', onclick: () => toggleTeacher(t) }, t.active ? 'Deactivate' : 'Activate'),
          h('button', { class: 'btn btn-sm btn-danger', type: 'button', onclick: () => deleteTeacher(t) }, 'Remove'),
        ] },
      ], rows, { empty: teacherSearch ? 'No teachers match.' : 'No teachers yet. Use "Add teacher" to create one.', rowClass: t => t.active ? '' : 'inactive' }));
    };
    const load = async () => {
      results.classList.add('loading');
      try {
        const data = await api('teachers-list');
        if (!isCurrent()) return;
        all = data.teachers;
        const active = all.filter(t => t.active);
        clear(stats).append(kpi('Active teachers', active.length, all.length - active.length ? `${all.length - active.length} deactivated` : null),
          kpi('Signed in this week', active.filter(t => t.last_sign_in_at && Date.now() - new Date(t.last_sign_in_at).getTime() < 7 * 864e5).length),
          kpi('Assignments set', all.reduce((n, t) => n + t.assignments, 0), 'by these teachers'));
        render();
      } catch (e) { report(e); } finally { results.classList.remove('loading'); }
    };
    search.addEventListener('input', debounce(() => { teacherSearch = search.value.trim(); render(); }, 150));
    reloadCurrent = load;
    await load();
  }

  async function editTeacher(existing) {
    const classes = await classNames().catch(() => []);
    const regenerate = (name, make) => h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onclick: e => { e.target.closest('form').elements[name].value = make(); } }, 'New');
    formDialog({
      title: existing ? 'Edit ' + existing.full_name : 'Add a teacher',
      wide: true,
      build: body => body.append(
        existing ? null : h('p', { class: 'note' }, 'Give the teacher these two codes. They sign in at the teacher portal with them. You can see both codes on this page at any time.'),
        h('div', { class: 'form-grid' },
          h('div', { class: 'full' }, field('Full name', input('full_name', existing?.full_name, { required: true, maxlength: 120 }))),
          existing ? null : field('Login code', h('div', { class: 'inline-input' }, input('login_code', newTeacherLogin(), { class: 'code-input', required: true, maxlength: 40, autocapitalize: 'characters', autocomplete: 'off' }), regenerate('login_code', newTeacherLogin)), '6 to 40 letters, digits or hyphens.'),
          existing ? null : field('Secret code', h('div', { class: 'inline-input' }, input('access_code', newTeacherSecret(), { class: 'code-input', required: true, maxlength: 60, autocapitalize: 'characters', autocomplete: 'off' }), regenerate('access_code', newTeacherSecret)), '6 to 60 characters, no spaces. Not case-sensitive.'),
          field('E-mail', input('email', existing?.email, { type: 'email', maxlength: 200 })),
          field('Phone', input('phone', existing?.phone, { type: 'tel', maxlength: 40 })),
          h('div', { class: 'full' }, field('Classes', input('classes', existing?.classes?.join(', '), { maxlength: 1200, placeholder: classes.slice(0, 3).join(', ') || '8A, 8B' }), 'Separate with commas. For your records.')),
          h('div', { class: 'full' }, field('Subjects', input('subjects', existing?.subjects?.join(', '), { maxlength: 600, placeholder: 'Maths, Physics' }), 'Separate with commas.')))),
      submit: async form => {
        const payload = { id: existing?.id, full_name: val(form, 'full_name'), email: val(form, 'email'), phone: val(form, 'phone'),
          subjects: val(form, 'subjects'), classes: val(form, 'classes') };
        if (!existing) {
          payload.login_code = val(form, 'login_code').toUpperCase();
          payload.access_code = val(form, 'access_code').toUpperCase();
          if (!TEACHER_LOGIN_RE.test(payload.login_code)) throw new Error('A login code is 6 to 40 letters, digits or hyphens.');
          if (!TEACHER_SECRET_RE.test(payload.access_code)) throw new Error('A secret code is 6 to 60 letters, digits or symbols, without spaces.');
          if (payload.access_code === payload.login_code) throw new Error('The secret code must be different from the login code.');
          payload.access_code_hash = await bcryptHash(payload.access_code);
        }
        const result = await api('teacher-save', payload);
        reloadCurrent();
        if (!existing) setTimeout(() => showCodes('Teacher sign-in codes for ' + payload.full_name, [['Login code', result.login_code], ['Secret code', result.access_code]]), 50);
        else toast('Teacher updated.');
        return true;
      },
    });
  }
  function resetTeacherCode(t) {
    formDialog({
      title: 'New secret code for ' + t.full_name,
      submitLabel: 'Save new code',
      build: body => body.append(h('p', { class: 'note' }, `The old secret code stops working and ${t.full_name} is signed out. The login code stays ${t.login_code}.`),
        field('New secret code', input('access_code', newTeacherSecret(), { class: 'code-input', required: true, maxlength: 60, autocapitalize: 'characters', autocomplete: 'off' }), '6 to 60 characters, no spaces.')),
      submit: async form => {
        const code = val(form, 'access_code').toUpperCase();
        if (!TEACHER_SECRET_RE.test(code)) throw new Error('A secret code is 6 to 60 letters, digits or symbols, without spaces.');
        if (code === t.login_code) throw new Error('The secret code must be different from the login code.');
        const r = await api('teacher-reset-code', { id: t.id, access_code: code, access_code_hash: await bcryptHash(code) });
        reloadCurrent();
        setTimeout(() => showCodes('New codes for ' + t.full_name, [['Login code', r.login_code], ['Secret code', r.access_code]]), 50);
        return true;
      },
    });
  }
  async function toggleTeacher(t) {
    if (t.active && !await confirmAction(`Deactivate ${t.full_name}? They are signed out and cannot sign in until you activate them again.`, { confirm: 'Deactivate', danger: true })) return;
    try { await api('teacher-active', { id: t.id, active: !t.active }); toast(t.active ? 'Teacher deactivated.' : 'Teacher activated.'); reloadCurrent(); } catch (e) { report(e); }
  }
  async function deleteTeacher(t) {
    if (!await confirmAction(`Remove ${t.full_name}'s account? Records they created stay. This cannot be undone.`, { title: 'Remove teacher', confirm: 'Remove', danger: true })) return;
    try { await api('teacher-delete', { id: t.id }); toast('Teacher removed.'); reloadCurrent(); } catch (e) { report(e); }
  }

  // ================================================================ absentee watchlist
  let absenteeFilter = { days: 30, min: 3, class_name: '' };
  async function viewAbsentees(view, { actions, sub }) {
    const classes = await classNames().catch(() => []);
    const period = segmented([[7, '7 days'], [30, '30 days'], [90, '90 days']], absenteeFilter.days, value => { absenteeFilter.days = value; route(); });
    const minSelect = select('min', [['2', '2 or more'], ['3', '3 or more'], ['5', '5 or more'], ['10', '10 or more']], absenteeFilter.min, { 'aria-label': 'Absences or late arrivals' });
    const cls = select('class', [['', 'All classes'], ...classes], absenteeFilter.class_name, { 'aria-label': 'Class' });
    minSelect.addEventListener('change', () => { absenteeFilter.min = Number(minSelect.value); route(); });
    cls.addEventListener('change', () => { absenteeFilter.class_name = cls.value; route(); });
    view.append(h('div', { class: 'card toolbar', style: 'padding:12px var(--pad)' }, field('Period', period), field('Absent or late', minSelect), field('Class', cls)));
    const data = await api('absentees', absenteeFilter);
    const rows = data.students;
    sub.textContent = `${fmtDate(data.from)} to ${fmtDate(data.to)}`;
    actions.append(actionButton('Export CSV', () => csvDownload(`nexora-absentees-${data.from}-to-${data.to}.csv`, rows,
      ['student_code', 'student_name', 'class_name', 'days_marked', 'present', 'absent', 'leave', 'late', 'absent_in_a_row', 'last_absent'])));
    view.append(
      h('div', { class: 'kpis' },
        kpi('On the watchlist', rows.length, `${data.min}+ absences or late arrivals`, { tone: rows.length ? 'bad' : 'ok' }),
        kpi('Absent today', data.absent_today, null, { tone: data.absent_today ? 'bad' : null }),
        kpi('Absent 3+ days in a row', rows.filter(r => r.absent_in_a_row >= 3).length, 'up to today', { tone: rows.some(r => r.absent_in_a_row >= 3) ? 'bad' : null }),
        kpi('Often late', rows.filter(r => r.late >= data.min).length, `${data.min}+ late arrivals`)),
      h('section', { class: 'card pane' }, h('div', { class: 'pane-body flush' }, table([
        { label: 'Student', render: r => cellMain(r.student_name, r.student_code) },
        { label: 'Class', key: 'class_name' },
        { label: 'Absent', render: r => r.absent ? h('strong', { class: 'tone-text-bad' }, r.absent) : '0' },
        { label: 'Late', key: 'late' },
        { label: 'Leave', key: 'leave' },
        { label: 'Attendance', render: r => { const p = r.days_marked ? Math.round(100 * r.present / r.days_marked) : 0; return h('div', { class: 'meter-cell' }, meter(p), p + '%'); } },
        { label: 'In a row', render: r => r.absent_in_a_row >= 2 ? badge(r.absent_in_a_row + ' days', r.absent_in_a_row >= 3 ? 'bad' : 'warn') : '—' },
        { label: 'Last absent', render: r => r.last_absent ? fmtDate(r.last_absent) : '—' },
        { label: '', cls: 'actions', render: r => h('button', { class: 'btn btn-sm', type: 'button', onclick: () => studentDetail(r.id) }, 'Open') },
      ], rows, { empty: 'Nobody is on the watchlist for this period.', onRow: r => studentDetail(r.id) }))));
  }

  // ================================================================ assignment completion
  let assignmentFilter = { from: daysAgo(30), to: daysAgo(-14), class_name: '', search: '' };
  const targetLabel = code => code === 'ALL' ? 'Whole school' : code.startsWith('CLASS:') ? 'Class ' + code.slice(6) : 'Student ' + code;
  async function viewAssignments(view, { actions }) {
    const classes = await classNames().catch(() => []);
    const from = input('from', assignmentFilter.from, { type: 'date', 'aria-label': 'Due from' });
    const to = input('to', assignmentFilter.to, { type: 'date', 'aria-label': 'Due to' });
    const cls = select('class', [['', 'All classes'], ...classes], assignmentFilter.class_name, { 'aria-label': 'Class' });
    const search = input('search', assignmentFilter.search, { type: 'search', placeholder: 'Title or subject', 'aria-label': 'Search assignments' });
    const apply = actionButton('Show', () => { assignmentFilter = { from: from.value, to: to.value, class_name: cls.value, search: search.value.trim() }; route(); });
    search.addEventListener('keydown', e => { if (e.key === 'Enter') apply.click(); });
    view.append(h('div', { class: 'card toolbar', style: 'padding:12px var(--pad)' }, field('Due from', from), field('Due to', to), field('Class', cls), field('Search', search), h('div', { style: 'align-self:end' }, apply)));
    const data = await api('assignment-completion', assignmentFilter);
    const list = data.assignments;
    const assigned = list.reduce((n, a) => n + a.assigned, 0);
    const completed = list.reduce((n, a) => n + a.completed, 0);
    const overdue = data.by_class.reduce((n, c) => n + c.overdue, 0);
    actions.append(actionButton('Export CSV', () => csvDownload(`nexora-assignments-${data.from}-to-${data.to}.csv`,
      list.map(a => ({ title: a.title, subject: a.subject, for: targetLabel(a.target_code), due_date: a.due_date, set_by: a.set_by, assigned: a.assigned, completed: a.completed, pending: a.assigned - a.completed, percent: a.assigned ? Math.round(100 * a.completed / a.assigned) : '' })))));
    view.append(
      h('div', { class: 'kpis' },
        kpi('Assignments', list.length, `due ${fmtDate(data.from)} to ${fmtDate(data.to)}`),
        kpi('Completion', pct(completed, assigned), `${completed} of ${assigned} submissions`, { tone: assigned && completed / assigned >= .75 ? 'ok' : assigned ? 'bad' : null }),
        kpi('Overdue, not done', overdue, 'past the due date', { tone: overdue ? 'bad' : null }),
        kpi('Students behind', data.behind.length, 'with overdue work')),
      h('div', { class: 'grid-2' },
        card('By class', 'completion %', [
          barChart(data.by_class.map(c => c.class_name), [{ values: data.by_class.map(c => c.assigned ? Math.round(100 * c.completed / c.assigned) : 0), color: '--chart-2', label: 'Completed' }], { suffix: '%', max: 100 }),
          table([
            { label: 'Class', key: 'class_name' }, { label: 'Assignments', key: 'assignments' },
            { label: 'Completed', render: c => `${c.completed} / ${c.assigned}` },
            { label: 'Overdue', render: c => c.overdue ? badge(String(c.overdue), 'bad') : '0' },
            { label: 'Rate', render: c => pct(c.completed, c.assigned) },
          ], data.by_class, { empty: 'No assignments in this period.' })]),
        card('Students behind', 'overdue and not completed', table([
          { label: 'Student', render: s => cellMain(s.student_name, `${s.student_code} · ${s.class_name}`) },
          { label: 'Not done', render: s => badge(`${s.pending} of ${s.assigned}`, s.pending >= 3 ? 'bad' : 'warn') },
          { label: '', cls: 'actions', render: s => h('button', { class: 'btn btn-sm', type: 'button', onclick: () => studentDetail(s.id) }, 'Open') },
        ], data.behind, { empty: 'Everyone is up to date.', onRow: s => studentDetail(s.id) }))),
      card('Assignments', `${list.length} in this period`, h('div', { class: 'flush-table' }, table([
        { label: 'Assignment', render: a => cellMain(a.title, [a.subject, a.set_by && 'set by ' + a.set_by].filter(Boolean).join(' · ')) },
        { label: 'For', render: a => targetLabel(a.target_code) },
        { label: 'Due', render: a => a.due_date ? [fmtDate(a.due_date), ' ', a.due_date < data.today && a.completed < a.assigned ? badge('Overdue', 'bad') : null] : '—' },
        { label: 'Completed', render: a => { const p = a.assigned ? Math.round(100 * a.completed / a.assigned) : 0; return h('div', { class: 'meter-cell' }, meter(p), `${a.completed} / ${a.assigned}`); } },
        { label: '', cls: 'actions', render: a => h('button', { class: 'btn btn-sm', type: 'button', onclick: () => assignmentDetail(a) }, 'Who is missing') },
      ], list, { empty: 'No assignments are due in this period.', onRow: a => assignmentDetail(a) }))));
  }

  async function assignmentDetail(a) {
    let data;
    try { data = await api('assignment-detail', { id: a.id }); } catch (e) { report(e); return; }
    const info = data.assignment;
    const students = data.students;
    const count = status => students.filter(s => s.status === status).length;
    const missing = students.filter(s => s.status !== 'Completed');
    formDialog({
      title: info.title,
      wide: true,
      build: body => body.append(
        h('p', { class: 'note' }, [info.subject, targetLabel(info.target_code), info.due_date ? 'due ' + fmtDate(info.due_date) : 'no due date', info.set_by && 'set by ' + info.set_by].filter(Boolean).join(' · ')),
        h('div', { class: 'kpis' }, kpi('Completed', count('Completed'), pct(count('Completed'), students.length), { tone: 'ok' }),
          kpi('Not completed', count('Not Completed'), null, { tone: count('Not Completed') ? 'bad' : null }), kpi('No response', count('No response'))),
        h('div', { class: 'section' }, h('h3', null, missing.length ? `Not completed (${missing.length})` : 'Everyone has completed it'), table([
          { label: 'Student', render: s => cellMain(s.student_name, `${s.student_code} · ${s.class_name}`) },
          { label: 'Status', render: s => assignmentBadge(s.status) },
          { label: 'Updated', render: s => s.updated_at ? ago(s.updated_at) : '—' },
          { label: 'Note', render: s => s.student_note || '—' },
        ], students, { empty: 'This assignment reaches no students.', onRow: s => studentDetail(s.id) }))),
      extraButtons: [
        h('button', { class: 'btn', type: 'button', onclick: () => csvDownload(`nexora-assignment-${info.id}.csv`, students, ['student_code', 'student_name', 'class_name', 'status', 'updated_at', 'student_note']) }, 'Download CSV'),
        missing.length && can('notifications') ? h('button', { class: 'btn', type: 'button', onclick: () => remindDialog(info, students, missing.length) }, 'Post a reminder') : null,
      ],
    });
  }

  function remindDialog(info, students, missingCount) {
    const target = info.target_code.startsWith('CLASS:') ? info.target_code : info.target_code === 'ALL' ? 'ALL' : students[0] ? 'CLASS:' + students[0].class_name : 'ALL';
    formDialog({
      title: 'Post a reminder',
      submitLabel: 'Post reminder',
      build: body => body.append(
        h('p', { class: 'note' }, `${missingCount} student${missingCount === 1 ? ' has' : 's have'} not completed it. The reminder appears as a notice for ${target === 'ALL' ? 'the whole school' : 'class ' + target.slice(6)} for 7 days.`),
        field('Send to', select('audience', [['students', 'Students'], ['parents', 'Parents'], ['all', 'Students, parents and teachers']], 'students')),
        field('Title', input('title', ('Reminder: ' + info.title).slice(0, 80), { required: true, maxlength: 80 })),
        field('Message', textarea('message', `Please complete "${info.title}"${info.due_date ? ' (due ' + fmtDate(info.due_date) + ')' : ''} and mark it as completed in the student portal.`.slice(0, 300), { required: true, maxlength: 300, rows: 3 }))),
      submit: async form => {
        await api('notify-send', { title: val(form, 'title'), message: val(form, 'message'), audience: val(form, 'audience'), target });
        toast('Reminder posted.');
        return true;
      },
    });
  }

  // ================================================================ parents
  // Parent requests: each time the parent portal was opened with a student
  // code. Read-only; parents have no accounts to add or edit.
  let parentSearch = '';
  async function viewParents(view, { isCurrent }) {
    view.append(h('p', { class: 'note' }, "Parents open the parent portal with their child's student code. Each request is listed here, newest first. Portal switches are under Settings."));
    const stats = h('div', { class: 'kpis' });
    const search = input('search', parentSearch, { type: 'search', placeholder: 'Search student, code or class', 'aria-label': 'Search parent requests' });
    const results = h('div', { class: 'pane-body flush' });
    view.append(stats, h('section', { class: 'card pane' }, h('div', { class: 'toolbar', style: 'padding-top:14px' }, search), results));
    const load = async () => {
      results.classList.add('loading');
      try {
        const data = await api('parent-requests', { search: parentSearch });
        if (!isCurrent()) return;
        clear(stats).append(kpi('Requests today', data.today, data.children_today + ' children'), kpi('Last 7 days', data.week),
          kpi('Wrong codes today', data.failed_today, null, { tone: data.failed_today ? 'bad' : null }));
        clear(results).append(table([
          { label: 'When', render: r => fmtDateTime(r.created_at) },
          { label: 'Student', render: r => r.student_name ? cellMain(r.student_name, r.student_code) : h('span', { class: 'mono' }, r.student_code) },
          { label: 'Class', render: r => r.class_name || '—' },
          { label: 'Result', render: r => r.success ? badge('Opened', 'ok') : badge('Wrong code', 'bad') },
        ], data.requests, { empty: parentSearch ? 'No requests match.' : 'No parent requests yet.' }));
      } catch (e) { report(e); } finally { results.classList.remove('loading'); }
    };
    search.addEventListener('input', debounce(() => { parentSearch = search.value.trim(); load(); }));
    reloadCurrent = load;
    await load();
  }

  // ================================================================ attendance and RFID
  let attendanceTab = 'overview';
  let attendanceRange = { from: daysAgo(29), to: today(), class_name: '' };
  let registerFilter = { date: today(), class_name: '', search: '' };

  async function viewAttendance(view, ctx) {
    const tabs = segmented([['overview', 'Overview'], ['register', 'Day register'], ['watchlist', 'Absentee watchlist'], ['rfid', 'RFID cards']], attendanceTab, value => { attendanceTab = value; route(); });
    view.append(h('div', { class: 'page-tabs' }, tabs));
    if (attendanceTab === 'register') return attendanceRegister(view, ctx);
    if (attendanceTab === 'watchlist') return viewAbsentees(view, ctx);
    if (attendanceTab === 'rfid') return rfidPanel(view, ctx);
    return attendanceOverview(view, ctx);
  }

  async function attendanceOverview(view, { actions }) {
    const classes = await classNames().catch(() => []);
    const from = input('from', attendanceRange.from, { type: 'date', 'aria-label': 'From' });
    const to = input('to', attendanceRange.to, { type: 'date', 'aria-label': 'To' });
    const cls = select('class', [['', 'All classes'], ...classes], attendanceRange.class_name, { 'aria-label': 'Class' });
    const apply = actionButton('Show', () => { attendanceRange = { from: from.value, to: to.value, class_name: cls.value }; route(); });
    actions.append(actionButton('Export CSV', async () => {
      try { const d = await api('report', { kind: 'attendance', from: attendanceRange.from, to: attendanceRange.to }); csvDownload(`nexora-attendance-${attendanceRange.from}-to-${attendanceRange.to}.csv`, d.rows); } catch (e) { report(e); }
    }));
    view.append(h('div', { class: 'card toolbar', style: 'padding:12px var(--pad)' }, field('From', from), field('To', to), field('Class', cls), h('div', { style: 'align-self:end' }, apply)));
    const data = await api('attendance-overview', attendanceRange);
    const t = data.totals;
    const marked = t.present + t.absent + t.leave;
    view.append(
      h('div', { class: 'kpis' }, kpi('Attendance rate', pct(t.present, marked), marked + ' records', { tone: 'ok' }), kpi('Present', t.present, t.late + ' late'),
        kpi('Absent', t.absent, null, { tone: t.absent ? 'bad' : null }), kpi('Leave', t.leave)),
      card('By day', null, barChart(data.by_day.map(d => d.date.slice(5)), [
        { values: data.by_day.map(d => d.present), color: '--chart-2', label: 'Present' },
        { values: data.by_day.map(d => d.absent + d.leave), color: '--chart-4', label: 'Absent or leave' }])),
      card('By class', null, table([
        { label: 'Class', key: 'class_name' }, { label: 'Students', key: 'students' }, { label: 'Present', key: 'present' }, { label: 'Late', key: 'late' },
        { label: 'Absent', key: 'absent' }, { label: 'Leave', key: 'leave' }, { label: 'Rate', render: c => pct(c.present, c.present + c.absent + c.leave) },
      ], data.by_class)));
  }

  async function printDayReport(date, className) {
    try {
      if (!window.NexoraDayReport) throw new Error('The report tool did not load. Reload the page and try again.');
      const data = await api('attendance-records', { date, class_name: className || '', search: '' });
      NexoraDayReport.print({ schoolName: session?.school || 'NEXORA', date: data.date || date, className, rows: data.records });
    } catch (e) { report(e); }
  }

  async function attendanceRegister(view, { isCurrent, actions }) {
    actions.append(actionButton('Download PDF', () => printDayReport(registerFilter.date, registerFilter.class_name), true));
    const classes = await classNames().catch(() => []);
    const day = input('date', registerFilter.date, { type: 'date', 'aria-label': 'Date', max: today() });
    const cls = select('class', [['', 'All classes'], ...classes], registerFilter.class_name, { 'aria-label': 'Class' });
    const search = input('search', registerFilter.search, { type: 'search', placeholder: 'Search student', 'aria-label': 'Search student' });
    const results = h('div', { class: 'pane-body flush' });
    view.append(h('p', { class: 'note' }, 'Every change asks for a reason and is kept in the audit trail with the previous value. RFID taps are recorded automatically by the readers.'),
      h('section', { class: 'card pane' }, h('div', { class: 'toolbar', style: 'padding-top:14px' }, day, cls, search), results));
    const load = async () => {
      results.classList.add('loading');
      try {
        const data = await api('attendance-records', registerFilter);
        if (!isCurrent()) return;
        const counts = data.records.reduce((c, r) => { c[r.status || 'Not marked'] = (c[r.status || 'Not marked'] || 0) + 1; return c; }, {});
        clear(results).append(h('p', { class: 'note', style: 'padding:0 var(--pad) 8px' }, fmtDate(data.date) + ': ' + Object.entries(counts).map(([k, v]) => `${v} ${k.toLowerCase()}`).join(' · ')),
          table([
            { label: 'Student', render: r => cellMain(r.student_name, `${r.student_code} · ${r.class_name}`) },
            { label: 'Status', render: r => {
              const statusSelect = select('status', [['', 'Not marked'], 'Present', 'Absent', 'Leave'], r.status || '', { class: 'status-select', 'aria-label': 'Status of ' + r.student_name });
              statusSelect.addEventListener('change', () => correct(r, statusSelect.value, r.is_late, statusSelect));
              return statusSelect;
            } },
            { label: 'Late', render: r => h('input', { type: 'checkbox', checked: r.is_late, disabled: r.status !== 'Present', 'aria-label': r.student_name + ' was late', onchange: e => correct(r, r.status, e.target.checked, e.target) }) },
            { label: 'Recorded', render: r => !r.id ? '—' : r.source === 'rfid' ? `RFID ${fmtTime(r.scanned_at)}${r.device_id ? ' · ' + r.device_id : ''}` : 'Manual' },
            { label: '', cls: 'actions', render: r => r.id ? h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onclick: () => deleteRecord(r) }, 'Delete record') : null },
          ], data.records, { empty: 'No students match.' }));
      } catch (e) { report(e); } finally { results.classList.remove('loading'); }
    };
    const correct = (r, status, late, control) => {
      if (!status) { control.value = r.status || ''; toast('To clear a record, use Delete record.', 'error'); return; }
      formDialog({
        title: `${r.student_name}: ${status}${status === 'Present' && late ? ' (late)' : ''}`,
        build: body => body.append(h('p', { class: 'note' }, `Was: ${r.status ? r.status + (r.is_late ? ' (late)' : '') : 'not marked'}. Date: ${fmtDate(registerFilter.date)}.`),
          field('Reason for the change', input('reason', '', { required: true, maxlength: 300, placeholder: 'e.g. Medical certificate received' }))),
        submit: async form => {
          const reason = val(form, 'reason');
          if (!reason) throw new Error('Enter a reason.');
          await api('attendance-correct', { student_code: r.student_code, date: registerFilter.date, status, is_late: status === 'Present' && late, reason });
          toast('Attendance saved.');
          load();
          return true;
        },
      });
      $('formDialog').addEventListener('close', () => load(), { once: true });
    };
    const deleteRecord = r => formDialog({
      title: `Delete ${r.student_name}'s record`,
      build: body => body.append(h('p', { class: 'note' }, 'The student is not affected. The deleted record is kept in the audit trail.'), field('Reason', input('reason', '', { required: true, maxlength: 300 }))),
      submitLabel: 'Delete record',
      submit: async form => { if (!val(form, 'reason')) throw new Error('Enter a reason.'); await api('attendance-delete', { id: r.id, reason: val(form, 'reason') }); toast('Record deleted.'); load(); return true; },
    });
    day.addEventListener('change', () => { registerFilter.date = day.value || today(); load(); });
    cls.addEventListener('change', () => { registerFilter.class_name = cls.value; load(); });
    search.addEventListener('input', debounce(() => { registerFilter.search = search.value.trim(); load(); }));
    reloadCurrent = load;
    await load();
  }

  async function rfidPanel(view) {
    const data = await api('rfid-overview');
    let cardSearch = '';
    const cardsBody = h('div', { class: 'pane-body flush' });
    const renderCards = () => clear(cardsBody).append(table([
      { label: 'Student', render: c => cellMain(c.student_name, `${c.student_code} · ${c.class_name}`) },
      { label: 'Card UID', render: c => h('span', { class: 'mono' }, c.card_uid) },
      { label: 'Since', render: c => fmtDate(c.created_at) },
      { label: 'Status', render: c => c.active ? badge('Active', 'ok') : badge('Inactive') },
      { label: '', cls: 'actions', render: c => h('button', { class: 'btn btn-sm', type: 'button', onclick: async () => {
        try { await api('card-active', { id: c.id, active: !c.active }); toast(c.active ? 'Card deactivated.' : 'Card activated.'); route(); } catch (e) { report(e); }
      } }, c.active ? 'Deactivate' : 'Activate') },
    ], data.cards.filter(c => !cardSearch || `${c.student_name} ${c.student_code} ${c.card_uid} ${c.class_name}`.toLowerCase().includes(cardSearch)), { empty: 'No cards match.', rowClass: c => c.active ? '' : 'inactive' }));
    renderCards();
    const assignUnknown = async uid => {
      const results = h('div', { class: 'picker-results' });
      formDialog({
        title: 'Assign card ' + uid,
        build: body => body.append(field('Find the student', h('input', { type: 'search', placeholder: 'Name or student ID', oninput: debounce(async e => {
          const term = e.target.value.trim();
          clear(results);
          if (!term) return;
          const found = await api('students-list', { search: term }).catch(err => { report(err); return { students: [] }; });
          results.append(...found.students.slice(0, 12).map(s => h('button', { type: 'button', onclick: async () => {
            try { await api('card-assign', { student_id: s.id, card_uid: uid }); $('formDialog').close(); toast(`Card assigned to ${s.student_name}.`); route(); } catch (err) { report(err); }
          } }, `${s.student_name} · ${s.class_name} · ${s.student_code}${s.card_uid ? ' (has ' + s.card_uid + ')' : ''}`)));
        }) })), results),
      });
    };
    view.append(
      h('div', { class: 'grid-2' },
        card('Readers', data.devices.length + ' registered', data.devices.length ? h('ul', { class: 'feed' }, data.devices.map(d => h('li', null,
          h('span', null, h('strong', null, d.device_id), h('span', { class: 'cell-sub' }, `Last seen ${ago(d.last_seen_at)} · v${d.firmware_version || '?'} · Wi-Fi ${d.wifi_rssi ?? '?'} dBm${d.queued_scans ? ' · ' + d.queued_scans + ' taps waiting' : ''}`)),
          d.online ? badge('Online', 'ok') : badge('Offline', 'bad')))) : h('p', { class: 'empty' }, 'No reader has connected yet.')),
        card('Unregistered cards', 'tapped in the last 14 days', data.unknown.length ? table([
          { label: 'Card UID', render: u => h('span', { class: 'mono' }, u.card_uid) }, { label: 'Taps', key: 'taps' }, { label: 'Last tap', render: u => fmtDateTime(u.last_tap) },
          { label: '', cls: 'actions', render: u => h('button', { class: 'btn btn-sm btn-primary', type: 'button', onclick: () => assignUnknown(u.card_uid) }, 'Assign') },
        ], data.unknown) : h('p', { class: 'empty' }, 'None. New cards appear here after their first tap.'))),
      data.duplicates.length ? h('div', { class: 'notice', style: 'border-left-color:var(--warn)' }, h('span', null, h('strong', null, 'Students with more than one active card: '),
        data.duplicates.map(d => `${d.student_name} (${d.cards.join(', ')})`).join('; '))) : null,
      h('section', { class: 'card pane' }, h('div', { class: 'pane-head' }, h('h2', null, 'Card registry', h('span', { class: 'sub' }, data.cards.filter(c => c.active).length + ' active')),
        h('div', { class: 'pane-actions' }, h('input', { type: 'search', placeholder: 'Search cards', 'aria-label': 'Search cards', style: 'width:220px', oninput: debounce(e => { cardSearch = e.target.value.trim().toLowerCase(); renderCards(); }, 150) }))), cardsBody),
      card("Today's taps", data.scans.length + ' taps', table([
        { label: 'Time', render: s => fmtTime(s.scanned_at) }, { label: 'Student', render: s => s.student_name ? cellMain(s.student_name, s.class_name) : h('span', { class: 'mono' }, s.card_uid) },
        { label: 'Reader', key: 'device_id' },
        { label: 'Result', render: s => ({ present_marked: badge(s.is_late ? 'Present · late' : 'Present', s.is_late ? 'warn' : 'ok'), already_marked: badge('Already marked'), unregistered_card: badge('Unknown card', 'bad'), student_unavailable: badge('Student missing', 'bad') }[s.result] || badge(s.result)) },
      ], data.scans, { empty: 'No taps today.' })));
    reloadCurrent = route;
  }

  // ================================================================ content
  let contentTab = 'announcements';
  async function viewContent(view, ctx) {
    view.append(h('div', null, segmented([['announcements', 'Announcements'], ['resources', 'Resources & notes']], contentTab, v => { contentTab = v; route(); })));
    if (contentTab === 'resources') return resourcesPanel(view, ctx);
    return announcementsPanel(view, ctx);
  }

  const contentState = a => {
    const now = Date.now();
    if (!a.published) return badge('Draft');
    if (a.expires_at && new Date(a.expires_at).getTime() <= now) return badge('Ended');
    if (a.publish_at && new Date(a.publish_at).getTime() > now) return badge('Scheduled ' + fmtDateTime(a.publish_at), 'accent');
    return badge('Published', 'ok');
  };
  const audienceChips = (aud, cls) => h('div', { class: 'chips' }, aud.map(x => h('span', { class: 'chip' }, x[0].toUpperCase() + x.slice(1))), cls ? h('span', { class: 'chip' }, 'Class ' + cls) : null);

  async function announcementsPanel(view, { actions }) {
    actions.append(actionButton('New announcement', () => editAnnouncement(), true));
    const data = await api('announcements-list');
    view.append(h('section', { class: 'card pane' }, h('div', { class: 'pane-body flush' }, table([
      { label: 'Announcement', render: a => cellMain((a.pinned ? '📌 ' : '') + a.title, a.body.length > 110 ? a.body.slice(0, 110) + '…' : a.body) },
      { label: 'For', render: a => audienceChips(a.audience, a.class_name) },
      { label: 'Status', render: contentState },
      { label: 'Updated', render: a => ago(a.updated_at) },
      { label: '', cls: 'actions', render: a => [
        h('button', { class: 'btn btn-sm', type: 'button', onclick: () => editAnnouncement(a) }, 'Edit'),
        h('button', { class: 'btn btn-sm', type: 'button', onclick: async () => { try { await api('announcement-save', { ...a, published: !a.published, publish_at: null }); toast(a.published ? 'Unpublished.' : 'Published.'); route(); } catch (e) { report(e); } } }, a.published ? 'Unpublish' : 'Publish'),
        h('button', { class: 'btn btn-sm btn-danger', type: 'button', onclick: async () => {
          if (!await confirmAction(`Delete "${a.title}"?`, { confirm: 'Delete', danger: true })) return;
          try { await api('announcement-delete', { id: a.id }); toast('Deleted.'); route(); } catch (e) { report(e); }
        } }, 'Delete'),
      ] },
    ], data.announcements, { empty: 'No announcements yet.' }))));
    reloadCurrent = route;
  }

  async function editAnnouncement(existing) {
    const classes = await classNames().catch(() => []);
    formDialog({
      title: existing ? 'Edit announcement' : 'New announcement',
      wide: true,
      build: body => body.append(
        field('Title', input('title', existing?.title, { required: true, maxlength: 160 })),
        field('Message', textarea('body', existing?.body, { required: true, maxlength: 5000, rows: 6 })),
        h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Show in portals'), audienceBoxes(existing?.audience || ['students', 'parents'])),
        h('div', { class: 'form-grid' },
          field('Only for class', select('class_name', [['', 'Every class'], ...classes], existing?.class_name || '')),
          field('Publish from', input('publish_at', localInput(existing?.publish_at), { type: 'datetime-local' }), 'Empty: straight away.'),
          field('Show until', input('expires_at', localInput(existing?.expires_at), { type: 'datetime-local' }), 'Empty: no end.'),
          h('div', { class: 'field', style: 'align-content:end' }, checkbox('pinned', 'Pin to the top', existing?.pinned))),
        checkbox('published', 'Published (visible in the portals)', existing ? existing.published : true)),
      submit: async form => {
        const toIso = v => (v ? new Date(v).toISOString() : null);
        await api('announcement-save', { id: existing?.id, title: val(form, 'title'), body: form.elements.body.value, audience: checkedValues(form, 'audience'), class_name: val(form, 'class_name') || null,
          pinned: checked(form, 'pinned'), published: checked(form, 'published'), publish_at: toIso(val(form, 'publish_at')), expires_at: toIso(val(form, 'expires_at')) });
        toast('Announcement saved.');
        if (location.hash === '#content') route();
        return true;
      },
    });
  }

  async function resourcesPanel(view, { actions }) {
    actions.append(actionButton('Add resource', () => editResource(), true));
    const data = await api('resources-list');
    const folders = [...new Set(data.resources.map(r => r.folder).filter(Boolean))];
    resourceFolders = folders;
    view.append(h('section', { class: 'card pane' }, h('div', { class: 'pane-body flush' }, table([
      { label: 'Resource', render: r => cellMain(r.title, [r.folder, r.description].filter(Boolean).join(' · ')) },
      { label: 'Type', render: r => r.kind === 'file' ? cellMain('File', `${r.file_name || ''} ${bytes(r.size_bytes)}`) : r.kind === 'link' ? cellMain('Link', r.url) : 'Note' },
      { label: 'For', render: r => audienceChips(r.audience, r.class_name) },
      { label: 'Status', render: r => r.published ? badge('Published', 'ok') : badge('Draft') },
      { label: '', cls: 'actions', render: r => [
        r.kind === 'file' ? h('button', { class: 'btn btn-sm', type: 'button', onclick: () => downloadResource(r) }, 'Download') : null,
        r.kind === 'link' ? h('a', { class: 'btn btn-sm', href: r.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open') : null,
        h('button', { class: 'btn btn-sm', type: 'button', onclick: () => editResource(r) }, 'Edit'),
        h('button', { class: 'btn btn-sm btn-danger', type: 'button', onclick: async () => {
          if (!await confirmAction(`Delete "${r.title}"?`, { confirm: 'Delete', danger: true })) return;
          try { await api('resource-delete', { id: r.id }); toast('Deleted.'); route(); } catch (e) { report(e); }
        } }, 'Delete'),
      ] },
    ], data.resources, { empty: 'No resources yet. Add notes, links or files (PDF, images, Office documents up to 700 KB).' }))));
    reloadCurrent = route;
  }
  let resourceFolders = [];

  async function downloadResource(r) {
    try {
      const file = await api('resource-download', { id: r.id });
      const binary = atob(file.data);
      const data = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
      saveBlob(new Blob([data], { type: file.mime_type || 'application/octet-stream' }), file.file_name || 'file');
    } catch (e) { report(e); }
  }

  async function editResource(existing) {
    const classes = await classNames().catch(() => []);
    let kind = existing?.kind || 'note';
    const kindParts = {};
    formDialog({
      title: existing ? 'Edit resource' : 'Add a resource',
      wide: true,
      build: body => {
        const kindSelect = select('kind', [['note', 'Note (text)'], ['link', 'Link (https)'], ['file', 'File (up to 700 KB)']], kind, { disabled: Boolean(existing) });
        kindParts.note = field('Note', textarea('body', existing?.body, { rows: 8, maxlength: 20000 }));
        kindParts.link = field('Link', input('url', existing?.url, { type: 'url', placeholder: 'https://', maxlength: 1000 }));
        kindParts.file = field(existing?.file_name ? 'Replace file (optional)' : 'File', h('input', { type: 'file', name: 'file', accept: '.pdf,.png,.jpg,.jpeg,.gif,.webp,.txt,.csv,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.zip' }),
          existing?.file_name ? `Current: ${existing.file_name} (${bytes(existing.size_bytes)})` : 'PDF, image, text, Office or ZIP, up to 700 KB.');
        const showKind = () => Object.entries(kindParts).forEach(([k, el]) => { el.hidden = k !== kind; });
        kindSelect.addEventListener('change', () => { kind = kindSelect.value; showKind(); });
        body.append(h('div', { class: 'form-grid' }, field('Type', kindSelect), field('Folder', input('folder', existing?.folder, { maxlength: 60, list: 'folderOptions', placeholder: 'e.g. Circulars' })),
          h('datalist', { id: 'folderOptions' }, resourceFolders.map(f => h('option', { value: f }))),
          h('div', { class: 'full' }, field('Title', input('title', existing?.title, { required: true, maxlength: 160 }))),
          h('div', { class: 'full' }, field('Description', input('description', existing?.description, { maxlength: 2000 })))),
          kindParts.note, kindParts.link, kindParts.file,
          h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Show in portals'), audienceBoxes(existing?.audience || ['students'])),
          field('Only for class', select('class_name', [['', 'Every class'], ...classes], existing?.class_name || '')),
          checkbox('published', 'Published (visible in the portals)', existing ? existing.published : true));
        showKind();
      },
      submit: async form => {
        const payload = { id: existing?.id, kind, title: val(form, 'title'), description: val(form, 'description'), folder: val(form, 'folder'), audience: checkedValues(form, 'audience'),
          class_name: val(form, 'class_name') || null, published: checked(form, 'published'), body: form.elements.body?.value, url: val(form, 'url') };
        const file = form.elements.file?.files?.[0];
        if (kind === 'file' && file) {
          if (file.size > MAX_FILE_BYTES) throw new Error('Files must be 700 KB or smaller (compress PDFs and photos first).');
          payload.file_name = file.name;
          payload.mime_type = file.type || 'application/octet-stream';
          payload.file_data = await readFileBase64(file);
        }
        await api('resource-save', payload);
        toast('Resource saved.');
        route();
        return true;
      },
    });
  }

  // ================================================================ notices
  async function viewNotifications(view) {
    const [data, classes] = await Promise.all([api('notify-history'), classNames().catch(() => [])]);
    // Step 1: who. Step 2: the message.
    let reach = 'school';
    const chosen = new Map(); // student id -> student
    const form = h('form', { class: 'form-stack', novalidate: true });
    const reachTabs = h('div');
    const reachBody = h('div', { class: 'form-stack' });
    const classSelect = select('class', classes.map(c => [c, 'Class ' + c]), classes[0] || '', { 'aria-label': 'Class' });
    const audienceSelect = select('audience', [], '');
    const setAudiences = () => {
      const options = reach === 'school'
        ? [['all', 'Everyone (students, parents and teachers)'], ['students', 'Students'], ['parents', 'Parents'], ['teachers', 'Teachers only']]
        : [['students', 'Students'], ['parents', 'Parents'], ['all', 'Students and their parents']];
      const keep = audienceSelect.value;
      clear(audienceSelect).append(...options.map(([v, l]) => h('option', { value: v, selected: v === keep }, l)));
    };
    const picked = h('div', { class: 'chips picked' });
    const found = h('div', { class: 'pick-results' });
    const studentSearch = input('student_search', '', { type: 'search', placeholder: 'Type a name or student ID', 'aria-label': 'Find students', autocomplete: 'off' });
    const pickClass = select('pick_class', [['', 'All classes'], ...classes], '', { 'aria-label': 'Class' });
    const drawPicked = () => clear(picked).append(chosen.size ? [...chosen.values()].map(s => h('span', { class: 'chip chip-removable' }, `${s.student_name} · ${s.class_name}`,
      h('button', { type: 'button', 'aria-label': 'Remove ' + s.student_name, onclick: () => { chosen.delete(s.id); drawPicked(); findStudents(); } }, '×'))) : h('span', { class: 'muted' }, 'No students chosen yet.'));
    const findStudents = debounce(async () => {
      const search = studentSearch.value.trim();
      if (!search && !pickClass.value) { clear(found); return; }
      try {
        const result = await api('students-list', { search, class_name: pickClass.value });
        const list = result.students.slice(0, 40);
        clear(found).append(list.length ? [
          pickClass.value && !search ? h('button', { class: 'btn btn-sm', type: 'button', onclick: () => { list.forEach(s => chosen.set(s.id, s)); drawPicked(); findStudents(); } }, `Add all ${list.length} in ${pickClass.value}`) : null,
          ...list.map(s => h('button', { type: 'button', class: 'pick-row', disabled: chosen.has(s.id), onclick: () => { chosen.set(s.id, s); drawPicked(); findStudents(); } },
            h('span', null, h('strong', null, s.student_name), ` · ${s.class_name} · ${s.student_code}`), h('span', { class: 'muted' }, chosen.has(s.id) ? 'Added' : 'Add'))),
        ] : h('p', { class: 'empty' }, 'No students match.'));
      } catch (e) { report(e); }
    });
    studentSearch.addEventListener('input', findStudents);
    pickClass.addEventListener('change', findStudents);
    const drawReach = () => {
      clear(reachTabs).append(segmented([['school', 'Whole school'], ['class', 'One class'], ['students', 'Chosen students']], reach, value => { reach = value; drawReach(); }));
      setAudiences();
      clear(reachBody).append(
        reach === 'class' ? field('Class', classSelect) : null,
        reach === 'students' ? [h('div', { class: 'form-grid' }, field('Find students', studentSearch), field('Class', pickClass)), found, field('Sending to', picked)] : null,
        field('Who sees it', audienceSelect));
      if (reach === 'students') drawPicked();
    };
    drawReach();
    const counter = h('span', { class: 'field-hint' }, '0 / 300');
    const message = textarea('message', '', { maxlength: 300, rows: 3, required: true, oninput: e => { counter.textContent = e.target.value.length + ' / 300'; } });
    form.append(h('h3', { class: 'step' }, '1. Who is it for?'), reachTabs, reachBody,
      h('h3', { class: 'step' }, '2. Your message'),
      field('Title', input('title', '', { maxlength: 80, required: true })), h('label', { class: 'field' }, h('span', null, 'Message'), message, counter),
      h('div', { class: 'form-actions' }, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Send')));
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const title = form.elements.title.value.trim();
      const text = message.value.trim();
      if (!title || !text) { toast('Enter a title and a message.', 'error'); return; }
      const payload = { title, message: text, audience: audienceSelect.value, target: 'ALL' };
      let where = 'the whole school';
      if (reach === 'class') {
        if (!classSelect.value) { toast('Choose a class.', 'error'); return; }
        payload.target = 'CLASS:' + classSelect.value;
        where = 'class ' + classSelect.value;
      } else if (reach === 'students') {
        if (!chosen.size) { toast('Choose at least one student.', 'error'); return; }
        payload.target = 'STUDENTS';
        payload.student_ids = [...chosen.keys()];
        where = chosen.size === 1 ? [...chosen.values()][0].student_name : chosen.size + ' students';
      }
      const who = audienceSelect.options[audienceSelect.selectedIndex].text.toLowerCase();
      if (!await confirmAction(`Send "${title}" to ${who} of ${where}? It stays at the top of their portal for 7 days.`, { confirm: 'Send' })) return;
      try { await api('notify-send', payload); toast('Message sent.'); route(); } catch (e) { report(e); }
    });
    const reachLabel = n => n.target === 'ALL' ? 'whole school' : n.target.startsWith('CLASS:') ? 'class ' + n.target.slice(6) : n.target.replace('STUDENTS:', '') + ' student(s)';
    view.append(
      card('Send a message', 'shows at the top of their portal for 7 days', [
        h('p', { class: 'note', style: 'margin-bottom:12px' }, 'Messages appear on the student dashboard, the parent portal and the teacher dashboard. Teachers also get an alert while their portal is open.'),
        form]),
      card('Sent messages', null, table([
        { label: 'Sent', render: n => fmtDateTime(n.created_at) },
        { label: 'Message', render: n => cellMain(n.title, n.message) },
        { label: 'To', render: n => cellMain(n.audience, reachLabel(n)) },
      ], data.history, { empty: 'Nothing sent yet.' })));
  }

  // ================================================================ reports
  const REPORTS = [
    ['class_attendance', 'Class-wise attendance'], ['monthly', 'Monthly attendance summary'], ['attendance', 'Attendance records'],
    ['students', 'Students'], ['activity', 'Administrative activity'],
  ];
  let reportState = { kind: 'class_attendance', from: daysAgo(29), to: today() };
  async function viewReports(view) {
    const kinds = REPORTS.filter(([k]) => k !== 'activity' || can('security'));
    const kindSelect = select('kind', kinds, reportState.kind, { 'aria-label': 'Report' });
    const from = input('from', reportState.from, { type: 'date', 'aria-label': 'From' });
    const to = input('to', reportState.to, { type: 'date', 'aria-label': 'To' });
    const run = actionButton('Show report', () => { reportState = { kind: kindSelect.value, from: from.value, to: to.value }; route(); }, true);
    view.append(h('div', { class: 'card toolbar', style: 'padding:12px var(--pad)' }, field('Report', kindSelect), field('From', from), field('To', to), h('div', { style: 'align-self:end' }, run)));
    const data = await api('report', reportState);
    const rows = data.rows;
    const label = kinds.find(([k]) => k === reportState.kind)?.[1] || 'Report';
    const columns = data.columns?.length ? data.columns : Object.keys(rows[0] || {});
    const pretty = key => key.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());
    const show = v => (v === null || v === undefined || v === '' ? '—' : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : /^\d{4}-\d{2}-\d{2}T/.test(String(v)) ? fmtDateTime(v) : Array.isArray(v) ? v.join(', ') : String(v));
    let chart = null;
    if (reportState.kind === 'class_attendance' && rows.length) chart = barChart(rows.map(r => r.class_name), [{ values: rows.map(r => Number(r.attendance_rate) || 0), color: '--chart-1', label: 'Attendance rate' }], { suffix: '%', max: 100 });
    if (reportState.kind === 'monthly' && rows.length) {
      const months = [...new Set(rows.map(r => r.month))].reverse();
      chart = barChart(months, [{ values: months.map(m => { const rs = rows.filter(r => r.month === m); const p = rs.reduce((s, r) => s + r.present, 0); const all = rs.reduce((s, r) => s + r.present + r.absent_or_leave, 0); return all ? Math.round(100 * p / all) : 0; }), color: '--chart-1', label: 'Attendance rate' }], { suffix: '%', max: 100 });
    }
    view.append(card(label, `${rows.length} row${rows.length === 1 ? '' : 's'}${reportState.kind === 'monthly' ? ' · last 12 months' : ['students', 'class_attendance', 'attendance', 'teachers', 'parents', 'activity'].includes(reportState.kind) ? ` · ${fmtDate(reportState.from)} to ${fmtDate(reportState.to)}` : ''}`, [
      chart,
      table(columns.map(c => ({ label: pretty(c), render: r => show(r[c]) })), rows.slice(0, 300), { empty: 'No data for this period.' }),
      rows.length > 300 ? h('p', { class: 'note', style: 'padding:8px var(--pad)' }, `Showing the first 300 of ${rows.length} rows. The download has all of them.`) : null,
    ], [h('button', { class: 'btn btn-sm', type: 'button', disabled: !rows.length, onclick: () => csvDownload(`nexora-${reportState.kind}-${reportState.from}-${reportState.to}.csv`, rows, columns) }, 'Download CSV'),
      h('button', { class: 'btn btn-sm', type: 'button', onclick: () => window.print() }, 'Print')]));
  }

  // ================================================================ principal's own codes
  async function resetMyCodes() {
    if (!await confirmAction('Create new login and secret codes for yourself? You will be signed out and must sign in with the new codes.', { confirm: 'Create new codes', danger: true })) return;
    try {
      const r = await api('admin-reset-codes', { id: session.admin.id });
      if (r.signed_out) $('codesDone').addEventListener('click', () => endLocalSession('Sign in with your new codes.'), { once: true });
      showCodes('Your new Admin Hub codes', [['Admin login code (level 2)', r.login_code], ['Secret code (level 3)', r.secret_code]]);
    } catch (e) { report(e); }
  }

  // ================================================================ data explorer
  const DATASETS = [
    ['students', 'Students'], ['attendance', 'Attendance records'], ['rfid_taps', 'RFID taps'], ['marks', 'Marks'], ['homework', 'Homework'],
    ['homework_status', 'Homework completion'], ['exams', 'Exams'], ['timetable', 'Timetable'],
    ['announcements', 'Announcements'], ['audit', 'Admin activity'],
  ];
  let explore = { dataset: 'students', search: '', class_name: '', from: '', to: '', offset: 0, limit: 100 };
  async function viewExplorer(view, { isCurrent }) {
    const classes = await classNames().catch(() => []);
    const sets = DATASETS.filter(([k]) => k !== 'audit' || can('security'));
    const setSelect = select('dataset', sets, explore.dataset, { 'aria-label': 'Data set' });
    const search = input('search', explore.search, { type: 'search', placeholder: 'Search', 'aria-label': 'Search' });
    const cls = select('class', [['', 'All classes'], ...classes], explore.class_name, { 'aria-label': 'Class' });
    const from = input('from', explore.from, { type: 'date', 'aria-label': 'From' });
    const to = input('to', explore.to, { type: 'date', 'aria-label': 'To' });
    const results = h('div', { class: 'pane-body flush' });
    const head = h('div', { class: 'pane-head' });
    view.append(h('div', { class: 'card toolbar', style: 'padding:12px var(--pad)' }, field('Data', setSelect), field('Search', search), field('Class', cls), field('From', from), field('To', to)),
      h('section', { class: 'card pane' }, head, results));
    const pretty = key => key.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());
    const show = v => (v === null || v === undefined || v === '' ? '—' : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : /^\d{4}-\d{2}-\d{2}T/.test(String(v)) ? fmtDateTime(v) : Array.isArray(v) ? v.join(', ') : String(v));
    const load = async () => {
      results.classList.add('loading');
      try {
        const data = await api('explore', explore);
        if (!isCurrent()) return;
        const columns = data.columns?.length ? data.columns : Object.keys(data.rows[0] || {});
        const first = data.total ? data.offset + 1 : 0;
        const last = data.offset + data.rows.length;
        clear(head).append(h('h2', null, sets.find(([k]) => k === explore.dataset)?.[1] || 'Records', h('span', { class: 'sub' }, `${first}–${last} of ${data.total}`)),
          h('div', { class: 'pane-actions' },
            h('button', { class: 'btn btn-sm', type: 'button', disabled: explore.offset === 0, onclick: () => { explore.offset = Math.max(0, explore.offset - explore.limit); load(); } }, 'Previous'),
            h('button', { class: 'btn btn-sm', type: 'button', disabled: last >= data.total, onclick: () => { explore.offset += explore.limit; load(); } }, 'Next'),
            h('button', { class: 'btn btn-sm', type: 'button', disabled: !data.total, onclick: async () => {
              try {
                const all = [];
                for (let offset = 0; offset < Math.min(data.total, 20000); offset += 500) all.push(...(await api('explore', { ...explore, offset, limit: 500 })).rows);
                csvDownload(`nexora-${explore.dataset}.csv`, all, columns);
              } catch (e) { report(e); }
            } }, 'Download CSV')));
        clear(results).append(table(columns.map(c => ({ label: pretty(c), render: r => show(r[c]) })), data.rows, { empty: 'Nothing matches these filters.' }));
      } catch (e) { report(e); } finally { results.classList.remove('loading'); }
    };
    const apply = () => { explore = { ...explore, dataset: setSelect.value, search: search.value.trim(), class_name: cls.value, from: from.value, to: to.value, offset: 0 }; load(); };
    [setSelect, cls, from, to].forEach(el => el.addEventListener('change', apply));
    search.addEventListener('input', debounce(apply, 300));
    reloadCurrent = load;
    await load();
  }

  // ================================================================ security and activity
  let securityTab = 'events';
  const EVENT_LABELS = {
    sign_in: ['Signed in', 'ok'], sign_out: ['Signed out', 'muted'], failed_school_code: ['Wrong school code', 'bad'], failed_login_code: ['Wrong admin login code', 'bad'],
    failed_secret_code: ['Wrong secret code', 'bad'], failed_step_up: ['Wrong confirmation code', 'bad'], account_locked: ['Account locked', 'bad'], locked_sign_in: ['Sign-in to a locked account', 'bad'],
    inactive_sign_in: ['Sign-in to a deactivated account', 'bad'], session_expired: ['Session ended', 'muted'], step_up: ['Confirmed with secret code', 'accent'], setup: ['Server set-up', 'accent'],
  };
  const shortAgent = ua => !ua ? '—' : /Android/i.test(ua) ? 'Android' : /iPhone|iPad/i.test(ua) ? 'iPhone / iPad' : /Windows/i.test(ua) ? 'Windows' : /Mac OS/i.test(ua) ? 'Mac' : /Linux/i.test(ua) ? 'Linux' : ua.slice(0, 30);
  async function viewSecurity(view, { actions }) {
    actions.append(actionButton('New codes for me', resetMyCodes));
    view.append(h('div', null, segmented([['events', 'Security events'], ['activity', 'Activity log'], ['sessions', 'Sessions']], securityTab, v => { securityTab = v; route(); })));
    if (securityTab === 'activity') {
      let term = '';
      const results = h('div', { class: 'pane-body flush' });
      const load = async () => {
        const data = await api('audit-log', { search: term }).catch(e => { report(e); return { entries: [] }; });
        clear(results).append(table([
          { label: 'When', render: e => fmtDateTime(e.created_at) }, { label: 'Who', render: e => e.actor_name || '—' },
          { label: 'What', render: e => cellMain(e.summary || e.action, e.action) },
          { label: '', cls: 'actions', render: e => e.details ? h('button', { class: 'btn btn-sm', type: 'button', onclick: () => formDialog({ title: e.summary || e.action, build: b => b.append(h('pre', { style: 'white-space:pre-wrap;font-size:12px;margin:0' }, JSON.stringify(e.details, null, 2)), null) }) }, 'Details') : null },
        ], data.entries, { empty: 'No activity matches.' }));
      };
      const search = h('input', { type: 'search', placeholder: 'Search activity', 'aria-label': 'Search activity', oninput: debounce(e => { term = e.target.value.trim(); load(); }) });
      view.append(h('section', { class: 'card pane' }, h('div', { class: 'toolbar', style: 'padding-top:14px' }, search,
        h('button', { class: 'btn btn-sm', type: 'button', onclick: async () => { try { const d = await api('report', { kind: 'activity', from: daysAgo(365), to: today() }); csvDownload('nexora-admin-activity.csv', d.rows); } catch (e) { report(e); } } }, 'Download CSV')), results));
      await load();
      return;
    }
    if (securityTab === 'sessions') {
      const data = await api('sessions-list');
      view.append(card('Admin Hub sessions', null, table([
        { label: 'Administrator', render: s => cellMain(s.display_name, s.id === data.current ? 'This session' : null) },
        { label: 'Signed in', render: s => fmtDateTime(s.created_at) }, { label: 'Last active', render: s => ago(s.last_seen_at) }, { label: 'Ends', render: s => fmtDateTime(s.expires_at) },
        { label: '', cls: 'actions', render: s => h('button', { class: 'btn btn-sm', type: 'button', onclick: async () => {
          try { const r = await api('session-revoke', { id: s.id }); if (r.signed_out) endLocalSession('You ended this session.'); else { toast('Session ended.'); route(); } } catch (e) { report(e); }
        } }, s.id === data.current ? 'Sign out' : 'End') },
      ], data.sessions)),
      card('Portal sessions', 'students and teachers currently signed in (7-day sessions)', [
        h('div', { class: 'kpis' }, kpi('Students', data.portal_sessions.students), kpi('Teachers', data.portal_sessions.teachers)),
        h('div', { class: 'form-actions', style: 'margin-top:12px' }, ...['teachers', 'students'].map(scope => h('button', { class: 'btn btn-danger', type: 'button', onclick: async () => {
          if (!await confirmAction(`Sign out every ${scope.slice(0, -1)} on every device? They must sign in again.`, { confirm: 'Sign out all ' + scope, danger: true })) return;
          try { const r = await api('session-revoke', { scope }); toast(`${r.removed} sessions ended.`); route(); } catch (e) { report(e); }
        } }, 'Sign out all ' + scope)))]));
      return;
    }
    let kind = 'failed';
    const results = h('div', { class: 'pane-body flush' });
    const load = async () => {
      const data = await api('security-log', { kind: kind || null }).catch(e => { report(e); return { events: [] }; });
      clear(results).append(table([
        { label: 'When', render: e => fmtDateTime(e.created_at) },
        { label: 'Event', render: e => badge(EVENT_LABELS[e.kind]?.[0] || e.kind, EVENT_LABELS[e.kind]?.[1] || 'muted') },
        { label: 'Administrator', render: e => e.display_name || '—' }, { label: 'Detail', render: e => e.detail || '—' },
      ], data.events, { empty: 'No events.' }));
    };
    const filter = select('kind', [['failed', 'Failed attempts'], ['', 'All events'], ['sign_in', 'Sign-ins'], ['account_locked', 'Lockouts'], ['step_up', 'Confirmations'], ['session_expired', 'Ended sessions']], kind, { 'aria-label': 'Filter' });
    filter.addEventListener('change', () => { kind = filter.value; load(); });
    view.append(h('section', { class: 'card pane' }, h('div', { class: 'toolbar', style: 'padding-top:14px' }, filter), results));
    await load();
  }

  // ================================================================ settings
  async function viewSettings(view) {
    const [data, classData] = await Promise.all([api('settings-get'), api('classes-list')]);
    const saveForm = (key, collect, message = 'Saved.') => async event => {
      event.preventDefault();
      const button = event.target.querySelector('button[type=submit]');
      button.disabled = true;
      try { await api('settings-save', { key, value: collect(event.target) }); toast(message); if (key === 'school') { session.school = collect(event.target).name; saveSession(); } } catch (e) { report(e); } finally { button.disabled = false; }
    };
    const s = data.school || {}, y = data.academic_year || {}, p = data.portal || {}, sec = data.security || {}, att = data.attendance || {};
    const submitRow = label => h('div', { class: 'form-actions' }, h('button', { class: 'btn btn-primary', type: 'submit' }, label || 'Save'));

    const schoolForm = h('form', { class: 'form-grid', novalidate: true, onsubmit: saveForm('school', f => ({ name: val(f, 'name'), address: val(f, 'address'), phone: val(f, 'phone'), email: val(f, 'email'), website: val(f, 'website') })) },
      h('div', { class: 'full' }, field('School name', input('name', s.name, { maxlength: 120 }))), h('div', { class: 'full' }, field('Address', input('address', s.address, { maxlength: 300 }))),
      field('Phone', input('phone', s.phone, { type: 'tel', maxlength: 40 })), field('E-mail', input('email', s.email, { type: 'email', maxlength: 200 })),
      h('div', { class: 'full' }, field('Website', input('website', s.website, { type: 'url', placeholder: 'https://', maxlength: 200 }))), h('div', { class: 'full' }, submitRow()));
    const yearForm = h('form', { class: 'form-grid', novalidate: true, onsubmit: saveForm('academic_year', f => ({ name: val(f, 'name'), starts_on: val(f, 'starts_on') || null, ends_on: val(f, 'ends_on') || null })) },
      h('div', { class: 'full' }, field('Academic year', input('name', y.name, { maxlength: 40, placeholder: '2026–27' }))),
      field('Starts', input('starts_on', y.starts_on, { type: 'date' })), field('Ends', input('ends_on', y.ends_on, { type: 'date' })), h('div', { class: 'full' }, submitRow()));
    const portalForm = h('form', { class: 'form-stack', novalidate: true, onsubmit: saveForm('portal', f => ({ parent_code_access: checked(f, 'parent_code_access'), parent_show_attendance: checked(f, 'parent_show_attendance'),
      parent_show_homework: checked(f, 'parent_show_homework'), parent_show_timetable: checked(f, 'parent_show_timetable'), parent_show_teacher_notes: checked(f, 'parent_show_teacher_notes') })) },
      h('div', { class: 'toggle-list' },
        checkbox('parent_code_access', 'Parents can open the parent portal with a student code', p.parent_code_access !== false, 'Turn off to close the parent portal for everyone.'),
        checkbox('parent_show_attendance', 'Show attendance to parents', p.parent_show_attendance !== false),
        checkbox('parent_show_homework', 'Show homework and completion to parents', p.parent_show_homework !== false),
        checkbox('parent_show_timetable', 'Show the timetable to parents', p.parent_show_timetable !== false),
        checkbox('parent_show_teacher_notes', "Show teachers' requests and areas to improve", p.parent_show_teacher_notes !== false)), submitRow());
    const attendanceForm = h('form', { class: 'form-grid', novalidate: true, onsubmit: saveForm('attendance', f => ({ late_after: val(f, 'late_after'), leaderboard_for_students: checked(f, 'leaderboard') })) },
      field('Late after', input('late_after', att.late_after || '08:15', { type: 'time', required: true }), 'RFID taps after this time are marked late.'),
      h('div', { class: 'field', style: 'align-content:end' }, checkbox('leaderboard', 'Show the attendance leaderboard to students', att.leaderboard_for_students !== false)), h('div', { class: 'full' }, submitRow()));
    const securityForm = h('form', { class: 'form-grid', novalidate: true, onsubmit: saveForm('security', f => ({ session_idle_minutes: Number(val(f, 'idle')), session_max_hours: Number(val(f, 'max')),
      lockout_threshold: Number(val(f, 'threshold')), lockout_minutes: Number(val(f, 'lockout')), step_up_minutes: Number(val(f, 'stepup')) }), 'Security settings saved. New limits apply from the next sign-in.') },
      field('Sign out after inactivity (minutes)', input('idle', sec.session_idle_minutes, { type: 'number', min: 5, max: 240 })),
      field('Longest session (hours)', input('max', sec.session_max_hours, { type: 'number', min: 1, max: 24 })),
      field('Wrong secret codes before lockout', input('threshold', sec.lockout_threshold, { type: 'number', min: 3, max: 20 })),
      field('Lockout length (minutes)', input('lockout', sec.lockout_minutes, { type: 'number', min: 5, max: 1440 })),
      field('Re-confirm sensitive actions after (minutes)', input('stepup', sec.step_up_minutes, { type: 'number', min: 1, max: 30 })),
      h('div', { class: 'full' }, submitRow()));

    const classesBody = h('div');
    const renderClasses = () => clear(classesBody).append(table([
      { label: 'Class', render: c => cellMain(c.name, c.managed ? null : 'Not set up here yet') },
      { label: 'Grade / division', render: c => [c.grade, c.division].filter(Boolean).join(' · ') || '—' },
      { label: 'Class teacher', render: c => c.class_teacher || '—' },
      { label: 'Students', render: c => String(c.students) },
      { label: '', cls: 'actions', render: c => [h('button', { class: 'btn btn-sm', type: 'button', onclick: () => editClass(c) }, 'Edit'),
        c.students ? null : h('button', { class: 'btn btn-sm btn-danger', type: 'button', onclick: async () => { try { await api('class-delete', { name: c.name }); invalidateClasses(); toast('Class removed.'); route(); } catch (e) { report(e); } } }, 'Remove')] },
    ], classData.classes, { empty: 'No classes yet.' }));
    const editClass = c => formDialog({
      title: c ? 'Edit class ' + c.name : 'Add a class',
      build: body => body.append(h('div', { class: 'form-grid' },
        h('div', { class: 'full' }, field('Class name', input('name', c?.name, { required: true, maxlength: 60 }), c ? 'Renaming moves every student, homework target and announcement of this class.' : 'e.g. 8A')),
        field('Grade', input('grade', c?.grade, { maxlength: 20 })), field('Division', input('division', c?.division, { maxlength: 20 })),
        h('div', { class: 'full' }, field('Class teacher', select('class_teacher_id', [['', 'None'], ...classData.teachers.map(t => [t.id, t.full_name])], c?.class_teacher_id || ''))))),
      submit: async form => {
        await api('class-save', { name: val(form, 'name'), rename_from: c?.name, grade: val(form, 'grade'), division: val(form, 'division'), class_teacher_id: val(form, 'class_teacher_id') || null });
        invalidateClasses();
        toast('Class saved.');
        route();
        return true;
      },
    });
    renderClasses();

    view.append(
      h('div', { class: 'grid-2' },
        card('School information', null, schoolForm),
        card('Academic year', null, yearForm),
        card('Parent portal', null, portalForm),
        card('Attendance', null, attendanceForm)),
      card('Classes and divisions', classData.classes.length + ' classes', classesBody, [h('button', { class: 'btn btn-sm btn-primary', type: 'button', onclick: () => editClass(null) }, 'Add class')]),
      h('div', { class: 'grid-2' },
        card('Admin Hub security', 'changes need your secret code', securityForm),
        card('Backup and access', null, [
          h('p', { class: 'note' }, 'Download a copy of the school records (students, attendance, cards, homework, marks, timetable, content, teachers, parents, classes, settings). Passwords, codes and uploaded files are not included.'),
          h('div', { class: 'form-actions', style: 'margin:10px 0 18px' }, h('button', { class: 'btn', type: 'button', onclick: async () => {
            try { const backup = await api('export-backup'); saveBlob(new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' }), `nexora-backup-${today()}.json`); toast('Backup downloaded.'); } catch (e) { report(e); }
          } }, 'Download backup (JSON)')),
          session.admin.is_primary ? h('form', { class: 'form-stack section', novalidate: true, onsubmit: async event => {
            event.preventDefault();
            const code = event.target.elements.school_code.value.trim();
            if (!await confirmAction('Change the school access code? Every administrator will need the new code from their next sign-in.', { confirm: 'Change code', danger: true })) return;
            try { await api('school-code-change', { school_code: code }); event.target.reset(); toast('School code changed. Share it privately with the other administrators.'); } catch (e) { report(e); }
          } }, h('h3', null, 'School access code (level 1)'), field('New school code', input('school_code', '', { class: 'code-input', minlength: 8, maxlength: 60, autocomplete: 'off', required: true }), '8 to 60 letters, digits or hyphens.'), submitRow('Change school code')) : null,
        ])));
  }

  // ================================================================ start
  (async function init() {
    if (!API) { setAuthStep(1, 'The NEXORA server address is not configured.'); return; }
    let stored = null;
    try { stored = JSON.parse(sessionStorage.getItem(STORE) || 'null'); } catch (_) {}
    if (stored?.token && (!stored.expires_at || stored.expires_at > Date.now())) {
      session = stored;
      openApp();
    } else {
      setAuthStep(1);
    }
  })();
})();
