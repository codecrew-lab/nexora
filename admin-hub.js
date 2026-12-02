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

  const CODES_NOTE = 'Write these down or hand them over privately now. They are stored only in scrambled form and cannot be shown again.';
  function showCodes(title, pairs, note = CODES_NOTE) {
    $('codesTitle').textContent = title;
    $('codesNote').textContent = note;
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
  // The principal's announcements and resources go to the teacher and parent portals.
  // Students get announcements from the Assignments page.
  const AUDIENCES = [['teachers', 'Teacher portal'], ['parents', 'Parent portal']];
  const audienceBoxes = (current = ['teachers']) => h('div', { class: 'check-grid' },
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
    dashboard: { title: 'Dashboard', render: viewDashboard },
    students: { title: 'Students', perm: 'students', render: viewStudents },
    teachers: { title: 'Teachers', perm: 'teachers', render: viewTeachers },
    parents: { title: 'Parents', perm: 'parents', render: viewParents },
    attendance: { title: 'RFID attendance', perm: 'attendance', render: viewAttendance },
    assignments: { title: 'Assignments', perm: 'students', render: viewAssignments },
    content: { title: 'Announcements & resources', perm: 'content', render: viewContent },
    reports: { title: 'Reports', perm: 'reports', render: viewReports },
    explorer: { title: 'Data explorer', perm: 'data', render: viewExplorer },
    security: { title: 'Security & activity', perm: 'security', render: viewSecurity },
    settings: { title: 'Settings', perm: 'settings', render: viewSettings },
  };
  let renderToken = 0;

  async function route() {
    if (!session) return;
    let name = location.hash.replace('#', '') || 'dashboard';
    if (!VIEWS[name] || (VIEWS[name].perm && !can(VIEWS[name].perm))) name = 'dashboard';
    const viewDef = VIEWS[name];
    document.querySelectorAll('#aurawaySidebar .nav a[href^="#"]').forEach(a => {
      const on = a.getAttribute('href') === '#' + name;
      a.classList.toggle('active', on);
      if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    document.title = viewDef.title + ' · Admin Hub · NEXORA';
    $('viewTitle').textContent = viewDef.title;
    $('viewSub').textContent = '';
    clear($('viewActions'));
    const view = clear($('view'));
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
        kpi('Teachers', data.counts.teachers, data.counts.teachers_inactive ? data.counts.teachers_inactive + ' deactivated' : 'with their own login', { onclick: can('teachers') ? () => go('teachers') : null }),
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
        can('content') ? actionButton('New announcement', () => { go('content'); setTimeout(() => editAnnouncement(), 50); }) : null,
        can('teachers') ? actionButton('Add a teacher', () => { go('teachers'); setTimeout(() => editTeacher(), 50); }) : null,
        can('students') ? actionButton('Assignment submissions', () => go('assignments')) : null,
        can('data') ? actionButton('Explore all data', () => go('explorer')) : null,
        can('attendance') ? actionButton("Today's RFID list", () => go('attendance')) : null,
        can('reports') ? actionButton('Download a report', () => go('reports')) : null)));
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
    let data;
    try { data = await api('student-get', { id }); } catch (e) { report(e); return; }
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
  // Teachers the principal adds sign in to the teacher portal with their own
  // login code and password. The principal can look both up again at any time.
  async function viewTeachers(view, { actions }) {
    actions.append(actionButton('Add teacher', () => editTeacher(), true));
    const data = await api('teachers-list');
    view.append(h('p', { class: 'note' }, 'Each teacher signs in at the teacher portal with their login code and password (Show login). The students a teacher adds are visible only to that teacher and to you.'));
    view.append(h('section', { class: 'card pane' }, h('div', { class: 'pane-body flush' }, table([
      { label: 'Teacher', render: t => cellMain(t.full_name, [t.email, t.phone].filter(Boolean).join(' · ')) },
      { label: 'Login code', render: t => h('span', { class: 'mono' }, t.login_code) },
      { label: 'Classes', render: t => t.classes.length ? h('div', { class: 'chips' }, t.classes.map(x => h('span', { class: 'chip' }, x))) : '—' },
      { label: 'Subjects', render: t => t.subjects.length ? h('div', { class: 'chips' }, t.subjects.map(x => h('span', { class: 'chip' }, x))) : '—' },
      { label: 'Last sign-in', render: t => ago(t.last_sign_in_at) },
      { label: 'Status', render: t => t.active ? badge('Active', 'ok') : badge('Deactivated', 'bad') },
      { label: '', cls: 'actions', render: t => [
        h('button', { class: 'btn btn-sm btn-primary', type: 'button', onclick: () => showTeacherLogin(t) }, 'Show login'),
        h('button', { class: 'btn btn-sm', type: 'button', onclick: () => editTeacher(t) }, 'Edit'),
        h('button', { class: 'btn btn-sm', type: 'button', onclick: () => resetTeacherPassword(t) }, 'New password'),
        h('button', { class: 'btn btn-sm', type: 'button', onclick: () => toggleTeacher(t) }, t.active ? 'Deactivate' : 'Activate'),
        h('button', { class: 'btn btn-sm btn-danger', type: 'button', onclick: () => deleteTeacher(t) }, 'Remove'),
      ] },
    ], data.teachers, { empty: 'No teachers yet. Add a teacher to give them a login.', rowClass: t => t.active ? '' : 'inactive' }))));
    reloadCurrent = route;
  }

  const TEACHER_PASSWORD = /^[A-Z0-9-]{8,40}$/;
  const LOGIN_NOTE = 'The teacher signs in at the teacher portal with these. You can see them again any time with Show login.';

  async function showTeacherLogin(t) {
    try {
      const r = await api('teacher-codes', { id: t.id });
      showCodes('Teacher login · ' + r.full_name, [['Login code', r.login_code], ['Password', r.password || 'Not stored. Use New password to set one.']], LOGIN_NOTE);
    } catch (e) { report(e); }
  }

  async function editTeacher(existing) {
    const classes = await classNames().catch(() => []);
    formDialog({
      title: existing ? 'Edit ' + existing.full_name : 'Add a teacher',
      wide: true,
      build: body => body.append(
        h('div', { class: 'form-grid' },
          h('div', { class: 'full' }, field('Full name', input('full_name', existing?.full_name, { required: true, maxlength: 120 }))),
          field('E-mail', input('email', existing?.email, { type: 'email', maxlength: 200 })),
          field('Phone', input('phone', existing?.phone, { type: 'tel', maxlength: 40 })),
          h('div', { class: 'full' }, field('Classes', input('classes', existing?.classes?.join(', '), { maxlength: 1200, placeholder: classes.slice(0, 3).join(', ') || '8A, 8B' }), 'Separate with commas. Announcements for a class reach its teachers.')),
          h('div', { class: 'full' }, field('Subjects', input('subjects', existing?.subjects?.join(', '), { maxlength: 600, placeholder: 'Maths, Physics' }), 'Separate with commas.')),
          existing ? null : field('Login code', input('login_code', '', { class: 'code-input', maxlength: 40, placeholder: 'Created if empty' }), '6 to 40 letters, digits or hyphens.'),
          existing ? null : field('Password', input('access_code', '', { class: 'code-input', maxlength: 40, placeholder: 'Created if empty' }), '8 to 40 letters, digits or hyphens. Not case-sensitive.'))),
      submit: async form => {
        const payload = { id: existing?.id, full_name: val(form, 'full_name'), email: val(form, 'email'), phone: val(form, 'phone'),
          subjects: val(form, 'subjects'), classes: val(form, 'classes'), role_id: null };
        if (!existing) {
          payload.login_code = (val(form, 'login_code') || randomCode('TCH', 2, 4)).toUpperCase();
          if (!/^[A-Z0-9-]{6,40}$/.test(payload.login_code)) throw new Error('A login code is 6 to 40 letters, digits or hyphens.');
          payload.access_code = (val(form, 'access_code') || randomCode('', 3, 4)).toUpperCase();
          if (!TEACHER_PASSWORD.test(payload.access_code)) throw new Error('A password is 8 to 40 letters, digits or hyphens.');
          payload.access_code_hash = await bcryptHash(payload.access_code);
        }
        const result = await api('teacher-save', payload);
        reloadCurrent();
        if (!existing) setTimeout(() => showCodes('Teacher login · ' + payload.full_name, [['Login code', result.login_code], ['Password', payload.access_code]], LOGIN_NOTE), 50);
        else toast('Teacher updated.');
        return true;
      },
    });
  }
  async function resetTeacherPassword(t) {
    if (!await confirmAction(`Give ${t.full_name} a new password? The old one stops working and they are signed out.`, { confirm: 'New password' })) return;
    try {
      const password = randomCode('', 3, 4).toUpperCase();
      const r = await api('teacher-reset-code', { id: t.id, access_code: password, access_code_hash: await bcryptHash(password) });
      showCodes('New password · ' + t.full_name, [['Login code', r.login_code], ['Password', password]], LOGIN_NOTE);
    } catch (e) { report(e); }
  }
  async function toggleTeacher(t) {
    if (t.active && !await confirmAction(`Deactivate ${t.full_name}? They are signed out and cannot sign in until reactivated.`, { confirm: 'Deactivate', danger: true })) return;
    try { await api('teacher-active', { id: t.id, active: !t.active }); toast(t.active ? 'Teacher deactivated.' : 'Teacher activated.'); reloadCurrent(); } catch (e) { report(e); }
  }
  async function deleteTeacher(t) {
    if (!await confirmAction(`Remove ${t.full_name}'s account? Records and students they added stay. This cannot be undone.`, { title: 'Remove teacher', confirm: 'Remove', danger: true })) return;
    try { await api('teacher-delete', { id: t.id }); toast('Teacher removed.'); reloadCurrent(); } catch (e) { report(e); }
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

  // ================================================================ RFID attendance
  // Students who tapped their RFID card on a day, by class.
  let rfidFilter = { date: today(), class_name: '' };
  const shiftDay = (date, n) => { const d = new Date(date + 'T12:00:00'); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

  async function viewAttendance(view, { actions, isCurrent }) {
    const date = input('date', rfidFilter.date, { type: 'date', max: today(), 'aria-label': 'Day' });
    const cls = h('select', { 'aria-label': 'Class' });
    const prev = h('button', { class: 'btn btn-sm', type: 'button' }, '‹ Previous day');
    const next = h('button', { class: 'btn btn-sm', type: 'button' }, 'Next day ›');
    const stats = h('div', { class: 'kpis' });
    const head = h('div', { class: 'pane-head' });
    const results = h('div', { class: 'pane-body flush' });
    let rows = [];
    actions.append(actionButton('Download CSV', () => csvDownload(`nexora-rfid-present-${rfidFilter.date}.csv`,
      rows.map(r => ({ time: r.scanned_at ? fmtTime(r.scanned_at) : '', student: r.student_name, student_code: r.student_code, class: r.class_name, status: r.is_late ? 'Late' : 'On time' })))));
    view.append(h('div', { class: 'card toolbar', style: 'padding:12px var(--pad)' }, field('Day', date), field('Class', cls), h('div', { class: 'quick', style: 'align-self:end' }, prev, next)),
      stats, h('section', { class: 'card pane' }, head, results));
    const load = async () => {
      date.value = rfidFilter.date;
      next.disabled = rfidFilter.date >= today();
      results.classList.add('loading');
      try {
        const data = await api('rfid-present', rfidFilter);
        if (!isCurrent()) return;
        rows = data.present;
        clear(cls).append(h('option', { value: '' }, 'All classes'), ...data.classes.map(c => h('option', { value: c, selected: c === rfidFilter.class_name }, c)));
        const late = rows.filter(r => r.is_late).length;
        clear(stats).append(kpi('Present by RFID', rows.length, `of ${data.total} student${data.total === 1 ? '' : 's'}`, { tone: 'ok' }),
          kpi('Late', late, null, { tone: late ? 'warn' : null }), kpi('Not tapped', Math.max(0, data.total - rows.length)));
        clear(head).append(h('h2', null, (rfidFilter.date === today() ? 'Today' : fmtDate(rfidFilter.date)) + (rfidFilter.class_name ? ' · ' + rfidFilter.class_name : ''),
          h('span', { class: 'sub' }, rows.length + ' present')));
        clear(results).append(table([
          { label: 'Time', render: r => r.scanned_at ? fmtTime(r.scanned_at) : '—' },
          { label: 'Student', render: r => cellMain(r.student_name, r.student_code) },
          { label: 'Class', render: r => r.class_name },
          { label: 'Status', render: r => r.is_late ? badge('Late', 'warn') : badge('On time', 'ok') },
        ], rows, { empty: 'Nobody tapped an RFID card on this day.' }));
      } catch (e) { report(e); } finally { results.classList.remove('loading'); }
    };
    date.addEventListener('change', () => { if (date.value) { rfidFilter.date = date.value > today() ? today() : date.value; load(); } });
    cls.addEventListener('change', () => { rfidFilter.class_name = cls.value; load(); });
    prev.addEventListener('click', () => { rfidFilter.date = shiftDay(rfidFilter.date, -1); load(); });
    next.addEventListener('click', () => { if (rfidFilter.date < today()) { rfidFilter.date = shiftDay(rfidFilter.date, 1); load(); } });
    reloadCurrent = load;
    await load();
  }

  // ================================================================ assignments
  // Every assignment teachers set, with each student's submission. The
  // principal can send an announcement to students from here.
  let assignmentFilter = { search: '', class_name: '' };
  const targetLabel = t => t === 'ALL' ? 'Every class' : t.startsWith('CLASS:') ? 'Class ' + t.slice(6) : 'Student ' + t;
  const SUBMISSION = { Completed: ['Submitted', 'ok'], 'Not Completed': ['Not done', 'bad'], 'Student Note': ['Note only', 'warn'], 'Not submitted': ['Not submitted', 'bad'] };

  async function viewAssignments(view, { isCurrent }) {
    const classes = await classNames().catch(() => []);
    const search = input('search', assignmentFilter.search, { type: 'search', placeholder: 'Search title or subject', 'aria-label': 'Search assignments' });
    const cls = select('class', [['', 'All classes'], ...classes], assignmentFilter.class_name, { 'aria-label': 'Class' });
    const results = h('div', { class: 'pane-body flush' });
    view.append(h('section', { class: 'card pane' }, h('div', { class: 'toolbar', style: 'padding-top:14px' }, search, cls), results));
    const load = async () => {
      results.classList.add('loading');
      try {
        const data = await api('assignments-list', assignmentFilter);
        if (!isCurrent()) return;
        clear(results).append(table([
          { label: 'Assignment', render: a => cellMain(a.title, a.subject) },
          { label: 'For', render: a => targetLabel(a.target_code) },
          { label: 'Teacher', render: a => a.teacher },
          { label: 'Due', render: a => a.due_date ? fmtDate(a.due_date) : '—' },
          { label: 'Submitted', render: a => badge(`${a.submitted} / ${a.students}`, a.students && a.submitted >= a.students ? 'ok' : a.submitted ? 'warn' : 'bad') },
          { label: '', cls: 'actions', render: a => h('button', { class: 'btn btn-sm', type: 'button', onclick: () => assignmentDetail(a.id) }, 'Open') },
        ], data.assignments, { empty: assignmentFilter.search || assignmentFilter.class_name ? 'No assignments match.' : 'No assignments yet.', onRow: a => assignmentDetail(a.id) }));
      } catch (e) { report(e); } finally { results.classList.remove('loading'); }
    };
    search.addEventListener('input', debounce(() => { assignmentFilter.search = search.value.trim(); load(); }));
    cls.addEventListener('change', () => { assignmentFilter.class_name = cls.value; load(); });
    reloadCurrent = load;
    await load();
  }

  async function assignmentDetail(id) {
    try {
      const data = await api('assignment-detail', { id });
      const a = data.assignment;
      const done = data.students.filter(s => s.status === 'Completed').length;
      formDialog({
        title: a.title,
        wide: true,
        build: body => body.append(
          h('p', { class: 'note' }, [a.subject, targetLabel(a.target_code), a.due_date ? 'Due ' + fmtDate(a.due_date) : null].filter(Boolean).join(' · ')),
          h('div', { class: 'kpis' }, kpi('Submitted', done, null, { tone: 'ok' }), kpi('Not submitted', data.students.length - done, null, { tone: data.students.length - done ? 'bad' : null })),
          h('div', { class: 'section' }, table([
            { label: 'Student', render: s => cellMain(s.student_name, s.student_code) },
            { label: 'Class', render: s => s.class_name },
            { label: 'Submission', render: s => badge(...(SUBMISSION[s.status] || [s.status])) },
            { label: 'Note', render: s => s.student_note || '—' },
            { label: 'When', render: s => s.updated_at ? fmtDateTime(s.updated_at) : '—' },
          ], data.students, { empty: 'No students are in this assignment\'s class.' }))),
        extraButtons: [h('button', { class: 'btn btn-primary', type: 'button', onclick: () => { $('formDialog').close(); studentAnnouncement(data); } }, 'Send announcement to students')],
      });
    } catch (e) { report(e); }
  }

  const classChecks = (classes, chosen) => h('div', { class: 'check-grid' },
    classes.map(c => h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'class_names', value: c, checked: chosen.includes(c) }), c)));

  // An announcement only for students: everyone in the chosen classes, or only
  // those who have not submitted this assignment.
  async function studentAnnouncement(detail) {
    const classes = await classNames().catch(() => []);
    const a = detail.assignment;
    const own = [...new Set(detail.students.map(s => s.class_name))];
    const pending = detail.students.filter(s => s.status !== 'Completed');
    const until = new Date(Date.now() + 7 * 864e5).toISOString();
    const radio = (value, text, on) => h('label', { class: 'check' }, h('input', { type: 'radio', name: 'who', value, checked: on }), text);
    formDialog({
      title: 'Announcement to students',
      wide: true,
      submitLabel: 'Send',
      build: body => body.append(
        h('p', { class: 'note' }, 'Students see it on their dashboard under "From the Principal".'),
        field('Title', input('title', 'Reminder: ' + a.title, { required: true, maxlength: 160 })),
        field('Message', textarea('body', `Please complete "${a.title}"${a.due_date ? ' by ' + fmtDate(a.due_date) : ''}.`, { required: true, maxlength: 5000, rows: 4 })),
        h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Send to'), h('div', { class: 'check-grid' },
          radio('pending', `Only students who have not submitted (${pending.length})`, pending.length > 0),
          radio('all', 'All students in the chosen classes', pending.length === 0))),
        h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Classes'), classChecks([...new Set([...own, ...classes])], own)),
        field('Show until', input('expires_at', localInput(until), { type: 'datetime-local' }), 'Empty: no end.')),
      submit: async form => {
        const who = form.querySelector('input[name="who"]:checked')?.value || 'all';
        const chosen = checkedValues(form, 'class_names');
        if (!chosen.length) throw new Error('Choose at least one class.');
        const codes = who === 'pending' ? pending.filter(s => chosen.includes(s.class_name)).map(s => s.student_code) : [];
        if (who === 'pending' && !codes.length) throw new Error('Everyone in those classes has submitted. Choose "All students" or other classes.');
        const expires = val(form, 'expires_at');
        await api('announcement-save', { title: val(form, 'title'), body: form.elements.body.value, audience: ['students'], class_names: chosen, student_codes: codes,
          published: true, pinned: false, expires_at: expires ? new Date(expires).toISOString() : null });
        toast(codes.length ? `Sent to ${codes.length} student${codes.length === 1 ? '' : 's'}.` : 'Sent to ' + chosen.join(', ') + '.');
        return true;
      },
    });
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
  const audienceChips = (aud, cls, classes = [], codes = []) => h('div', { class: 'chips' }, aud.map(x => h('span', { class: 'chip' }, x[0].toUpperCase() + x.slice(1))),
    (classes?.length ? classes : cls ? [cls] : []).map(c => h('span', { class: 'chip' }, 'Class ' + c)), codes?.length ? h('span', { class: 'chip' }, codes.length + ' student' + (codes.length === 1 ? '' : 's')) : null);

  async function announcementsPanel(view, { actions }) {
    actions.append(actionButton('New announcement', () => editAnnouncement(), true));
    const data = await api('announcements-list');
    view.append(h('section', { class: 'card pane' }, h('div', { class: 'pane-body flush' }, table([
      { label: 'Announcement', render: a => cellMain((a.pinned ? '📌 ' : '') + a.title, a.body.length > 110 ? a.body.slice(0, 110) + '…' : a.body) },
      { label: 'For', render: a => audienceChips(a.audience, a.class_name, a.class_names, a.student_codes) },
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
        existing?.audience?.includes('students')
          ? h('p', { class: 'note' }, 'For students' + (existing.student_codes?.length ? ` (${existing.student_codes.length} chosen)` : '') + '. Sent from the Assignments page.')
          : h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Show in portals'), audienceBoxes(existing?.audience || ['teachers'])),
        h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Only for classes (none ticked: every class)'),
          classChecks(classes, existing?.class_names?.length ? existing.class_names : existing?.class_name ? [existing.class_name] : [])),
        h('div', { class: 'form-grid' },
          field('Publish from', input('publish_at', localInput(existing?.publish_at), { type: 'datetime-local' }), 'Empty: straight away.'),
          field('Show until', input('expires_at', localInput(existing?.expires_at), { type: 'datetime-local' }), 'Empty: no end.'),
          h('div', { class: 'field', style: 'align-content:end' }, checkbox('pinned', 'Pin to the top', existing?.pinned))),
        checkbox('published', 'Published (visible in the portals)', existing ? existing.published : true)),
      submit: async form => {
        const toIso = v => (v ? new Date(v).toISOString() : null);
        await api('announcement-save', { id: existing?.id, title: val(form, 'title'), body: form.elements.body.value, audience: existing?.audience?.includes('students') ? existing.audience : checkedValues(form, 'audience'), class_name: null, class_names: checkedValues(form, 'class_names'), student_codes: existing?.student_codes || [],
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
