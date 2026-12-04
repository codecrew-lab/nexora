// NEXORA Principal Hub, part 2: attendance, RFID, academics, examinations,
// timetable, announcements, notifications, reports, settings and audit trail.
// Uses the helpers that principal-hub.js shares on window.PH.
(function () {
  'use strict';
  const { $, $$, esc, num, pct, fmtPct, fmtDate, fmtDay, fmtTime, fmtDateTime, ago, isoDay, localInput, debounce, label, toast, modal, confirmDialog, api, table,
    loading, emptyState, badge, statusBadge, attBadge, tapBadge, barChart, hbars, download, toCSV, cellText, printDocument, printTable, lookups, options, chipOptions,
    checkedValues, studentPicker, views, go, actionsBar, autoRefresh, studentProfile } = window.PH;
  const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  const hhmm = t => String(t || '').slice(0, 5);
  const tabsHtml = (id, items, on) => `<div class="tabs" id="${id}">${items.map(([k, v]) => `<button data-t="${k}" class="${k === on ? 'on' : ''}">${esc(v)}</button>`).join('')}</div>`;
  const onTabs = (id, fn) => $$(`#${id} button`).forEach(b => b.addEventListener('click', () => { $$(`#${id} button`).forEach(x => x.classList.toggle('on', x === b)); fn(b.dataset.t); }));
  const fail = error => { if (error?.code !== 'cancelled') toast(error.message, 'bad'); };

  // =====================================================================
  // Attendance
  // =====================================================================
  views.attendance = {
    title: 'Attendance',
    sub: 'School-wide register, live RFID monitor and corrections',
    async render(root, params) {
      let tab = params.tab || 'register';
      const lk = await lookups();
      root.innerHTML = tabsHtml('aTabs', [['register', 'Daily register'], ['live', 'Live monitor'], ['trends', 'Trends'], ['corrections', 'Corrections log']].filter(([k]) => !PH.staff || k !== 'corrections'), tab) + '<div id="aPane" style="display:grid;gap:18px"></div>';
      const state = { date: isoDay(), class_name: '', status: params.status || '', search: '' };
      const pane = () => $('#aPane');
      const show = async t => {
        tab = t;
        actionsBar('');
        pane().innerHTML = `<div class="card">${loading()}</div>`;
        try {
          if (t === 'register') await register();
          if (t === 'live') await live();
          if (t === 'trends') await trends();
          if (t === 'corrections') await corrections();
        } catch (error) { pane().innerHTML = `<div class="card">${emptyState('Could not load.', ' ' + error.message)}</div>`; }
      };

      async function register() {
        actionsBar('<button class="btn" id="arCsv">Export CSV</button><button class="btn" id="arPdf">PDF</button>');
        pane().innerHTML = `<div class="card"><div class="card-body"><div class="filters">
            <label class="field"><span>Date</span><input type="date" id="arDate" value="${state.date}" max="${isoDay()}"></label>
            <label class="field"><span>Class</span><select id="arClass">${options(lk.classes, state.class_name, { blank: 'All classes' })}</select></label>
            <label class="field"><span>Show</span><select id="arStatus">${options([{ value: 'present', label: 'Present' }, { value: 'late', label: 'Late' }, { value: 'absent', label: 'Absent' }, { value: 'leave', label: 'Leave' },
              { value: 'unmarked', label: 'No record yet' }, { value: 'corrected', label: 'Corrected' }], state.status, { blank: 'Everyone' })}</select></label>
            <label class="field grow"><span>Search</span><input type="search" id="arSearch" value="${esc(state.search)}" placeholder="Student name or code"></label></div></div></div>
          <div class="stats" id="arStats"></div>
          <div class="card"><div class="card-head"><h2 id="arTitle">Register</h2><span class="sub">Click a student to correct their status. Every correction needs a reason and is logged.</span></div><div class="card-body flush" id="arTable">${loading()}</div></div>`;
        let rows = [];
        const load = async () => {
          $('#arTable').innerHTML = loading();
          const all = (await api('attendance-records', { date: state.date, class_name: state.class_name, search: state.search })).records;
          const c = { total: all.length, present: 0, late: 0, absent: 0, leave: 0, none: 0 };
          all.forEach(r => { if (!r.status) c.none++; else if (r.status === 'Present') { c.present++; if (r.is_late) c.late++; } else c[r.status.toLowerCase()]++; });
          $('#arStats').innerHTML = [['Students', c.total, ''], ['Present', c.present, 'present'], ['Late', c.late, 'late'], ['Absent', c.absent, 'absent'], ['Leave', c.leave, 'leave'], ['No record', c.none, 'unmarked'],
            ['Rate', fmtPct(pct(c.present, c.total)), '']].map(([k, v, f]) => `<button class="stat" data-f="${f}"><span class="label">${k}</span><span class="value">${typeof v === 'string' ? v : num(v)}</span></button>`).join('');
          $$('#arStats [data-f]').forEach(b => b.addEventListener('click', () => { state.status = b.dataset.f; $('#arStatus').value = state.status; draw(all); }));
          draw(all);
        };
        const draw = all => {
          const f = state.status;
          rows = all.filter(r => !f || (f === 'present' && r.status === 'Present') || (f === 'late' && r.status === 'Present' && r.is_late) || (f === 'absent' && r.status === 'Absent')
            || (f === 'leave' && r.status === 'Leave') || (f === 'unmarked' && !r.status) || (f === 'corrected' && r.corrected_at));
          $('#arTitle').textContent = `Register · ${fmtDay(state.date)} · ${rows.length} student${rows.length === 1 ? '' : 's'}`;
          $('#arTable').replaceChildren(table([
            { key: 'student_name', label: 'Student', render: r => `<span class="cell-strong">${esc(r.student_name)}</span><span class="cell-sub mono">${esc(r.student_code)}</span>` },
            { key: 'class_name', label: 'Class' },
            { key: 'status', label: 'Status', value: r => r.status || '', render: r => attBadge(r) + (r.corrected_at ? ` ${badge('Corrected', 'gold')}` : '') },
            { key: 'scanned_at', label: 'Tap time', render: r => (r.source === 'rfid' ? `${fmtTime(r.scanned_at)}<span class="cell-sub">${esc(r.device_id || '')}</span>` : r.status ? 'Manual' : '—') },
            { key: 'id', label: '', sort: false, render: () => '<button class="btn btn-sm">Correct</button>' },
          ], rows, { empty: 'No students match.', onRow: r => correct(r, load) }));
          $$('#arTable tbody tr').forEach((tr, i) => tr.querySelector('.btn')?.addEventListener('click', () => correct(rows[Number(tr.dataset.i)], load)));
        };
        $('#arDate').addEventListener('change', e => { state.date = e.target.value || isoDay(); load(); });
        $('#arClass').addEventListener('change', e => { state.class_name = e.target.value; load(); });
        $('#arStatus').addEventListener('change', e => { state.status = e.target.value; load(); });
        $('#arSearch').addEventListener('input', debounce(e => { state.search = e.target.value; load(); }, 300));
        const cols = ['class_name', 'student_code', 'student_name', 'status', 'is_late', 'source', 'scanned_at', 'device_id', 'corrected_by'].map(k => ({ key: k, label: label(k) }));
        $('#arCsv').addEventListener('click', () => download(`attendance-${state.date}.csv`, toCSV(cols, rows)));
        $('#arPdf').addEventListener('click', () => printDocument('Daily attendance', `${fmtDay(state.date)}${state.class_name ? ' · ' + state.class_name : ''}`,
          printTable(cols, rows.map(r => ({ ...r, status: r.status || 'Not marked', scanned_at: r.scanned_at ? fmtTime(r.scanned_at) : '' })))));
        await load();
      }

      function correct(r, reload) {
        const m = modal({
          title: `Correct attendance · ${r.student_name}`,
          body: `<p>${fmtDay(state.date)} · currently ${attBadge(r)} ${r.source === 'rfid' ? `(RFID tap at ${fmtTime(r.scanned_at)}, ${esc(r.device_id || '')})` : ''}</p>
            <div class="form-grid"><label class="field"><span>New status</span><select id="acStatus">${options(['Present', 'Absent', 'Leave'], r.status || 'Present')}</select></label>
            <label class="check" style="align-self:end"><input type="checkbox" id="acLate" ${r.is_late ? 'checked' : ''}> Late arrival</label>
            <label class="field full"><span>Reason (required, kept in the corrections log)</span><textarea id="acReason" maxlength="300" rows="2"></textarea></label></div>
            <p class="note">${PH.staff ? 'Teacher sign-in mode: the change is saved as a teacher edit; the reason log arrives with the server update. The RFID tap stays in the scan history.' : 'The original RFID tap time and reader stay on the record, and the tap stays in the scan history. Your name and the time of the correction are recorded.'}</p>`,
          actions: [
            ...(r.id ? [{ label: 'Remove record', kind: 'danger', onClick: async () => {
              const reason = $('#acReason', m.root).value.trim();
              if (reason.length < 3) throw new Error('Give a reason (at least 3 characters).');
              await api('attendance-delete', { id: r.id, reason });
              toast('Record removed and logged.');
              reload();
            } }] : []),
            { label: 'Cancel' },
            { label: 'Save correction', kind: 'gold', onClick: async () => {
              await api('attendance-correct', { date: state.date, student_code: r.student_code, status: $('#acStatus', m.root).value, is_late: $('#acLate', m.root).checked, reason: $('#acReason', m.root).value });
              toast('Attendance corrected and logged.');
              reload();
            } },
          ],
        });
      }

      async function live() {
        pane().innerHTML = `<div class="stats" id="lvStats"></div><div class="grid g-2-1">
          <div class="card"><div class="card-head"><h2>Live RFID taps</h2><span class="sub" id="lvClock">Updates every 5 seconds</span><span class="dot on" title="Live"></span></div><div class="list" id="lvTaps" style="max-height:560px;overflow:auto"></div></div>
          <div class="card"><div class="card-head"><h2>Readers</h2></div><div class="list" id="lvDevices"></div></div></div>`;
        let since = 0;
        let taps = [];
        const tick = async () => {
          if (!$('#lvTaps')) return;
          const d = await api('attendance-live', { since_id: since });
          const t = d.today;
          $('#lvStats').innerHTML = [['Present', t.present], ['Late', t.late], ['Absent', t.absent], ['Leave', t.leave], ['By RFID', t.rfid], ['Not marked', Math.max(0, t.students - t.present - t.absent - t.leave)]]
            .map(([k, v]) => `<div class="stat" style="cursor:default"><span class="label">${k}</span><span class="value">${num(v)}</span></div>`).join('');
          if (d.taps.length) { since = Math.max(since, ...d.taps.map(x => Number(x.id))); taps = [...d.taps, ...taps].slice(0, 200); }
          $('#lvTaps').innerHTML = taps.map(x => `<div class="list-item"><div class="grow"><strong>${esc(x.student_name || 'Unknown card')}</strong> <small>${esc(x.class_name || x.card_uid)}</small><br><small>${esc(x.device_id)}${x.is_late ? ' · late' : ''}</small></div>${tapBadge(x.result)}<small>${fmtTime(x.scanned_at)}</small></div>`).join('') || emptyState('No taps today yet.', ' New taps appear here as students arrive.');
          $('#lvDevices').innerHTML = d.devices.map(v => `<div class="list-item"><span class="dot ${v.online ? 'on' : 'off'}"></span><div class="grow"><strong>${esc(v.device_id)}</strong><br><small>Last seen ${ago(v.last_seen_at)}${v.queued_scans ? ` · ${v.queued_scans} queued` : ''}${v.wifi_rssi ? ` · Wi-Fi ${v.wifi_rssi} dBm` : ''}</small></div></div>`).join('') || emptyState('No readers have connected yet.');
          $('#lvClock').textContent = `Updated ${fmtTime(new Date())}`;
        };
        await tick();
        autoRefresh(() => { if (PH.current === 'attendance' && $('#lvTaps')) tick().catch(() => {}); }, 5000);
      }

      async function trends() {
        const from = state.from || isoDay(-29), to = state.to || isoDay();
        pane().innerHTML = `<div class="card"><div class="card-body"><div class="filters"><label class="field"><span>From</span><input type="date" id="trFrom" value="${from}"></label>
          <label class="field"><span>To</span><input type="date" id="trTo" value="${to}" max="${isoDay()}"></label>
          <label class="field"><span>Class</span><select id="trClass">${options(lk.classes, state.class_name, { blank: 'All classes' })}</select></label></div></div></div><div id="trBody" class="grid">${loading()}</div>`;
        const load = async () => {
          const body = { from: $('#trFrom').value, to: $('#trTo').value, class_name: $('#trClass').value };
          state.from = body.from; state.to = body.to; state.class_name = body.class_name;
          const [days, classes, watch] = await Promise.all([api('report', { ...body, kind: 'attendance_days' }), api('report', { ...body, kind: 'attendance_classes' }),
            api('absentees', { days: 30, min: 3, class_name: body.class_name })]);
          $('#trBody').innerHTML = `<div class="card"><div class="card-head"><h2>Day by day</h2></div><div class="card-body flush">${barChart(days.rows.filter(d => d.present + d.absent + d.leave > 0).map(d => ({ label: fmtDate(d.date).split(' ').slice(0, 2).join(' '),
              ontime: d.present - d.late, late: d.late, absent: d.absent, leave: d.leave })), [{ key: 'ontime', label: 'On time', color: 'var(--c2)' }, { key: 'late', label: 'Late', color: 'var(--c3)' },
              { key: 'absent', label: 'Absent', color: 'var(--c4)' }, { key: 'leave', label: 'Leave', color: 'var(--c1)' }])}</div></div>
            <div class="grid g2"><div class="card"><div class="card-head"><h2>Class comparison</h2></div><div class="card-body">${hbars(classes.rows.map(c => ({ label: c.class_name, value: c.attendance_rate === null ? null : Number(c.attendance_rate) })))}</div></div>
            <div class="card"><div class="card-head"><h2>Absentee watchlist</h2><span class="sub">3+ absences or late arrivals in 30 days</span></div><div class="card-body flush" id="trWatch"></div></div></div>`;
          $('#trWatch').replaceChildren(table([{ key: 'student_name', label: 'Student', render: r => `${esc(r.student_name)}<span class="cell-sub">${esc(r.class_name)}</span>` }, { key: 'absent', label: 'Absent', num: true },
            { key: 'late', label: 'Late', num: true }, { key: 'absent_in_a_row', label: 'In a row', num: true }, { key: 'last_absent', label: 'Last absent', render: r => fmtDate(r.last_absent) }],
            watch.students, { empty: 'No students on the watchlist.', onRow: r => studentProfile(r.id) }));
        };
        ['#trFrom', '#trTo', '#trClass'].forEach(s => $(s).addEventListener('change', () => load().catch(fail)));
        await load();
      }

      async function corrections() {
        actionsBar('<button class="btn" id="coCsv">Export CSV</button>');
        pane().innerHTML = `<div class="card"><div class="card-head"><h2>Corrections log</h2><span class="sub">Permanent: entries cannot be edited or deleted</span><input type="search" id="coSearch" placeholder="Student, code or reason" style="max-width:260px"></div><div class="card-body flush" id="coTable">${loading()}</div></div>`;
        let rows = [];
        const load = async (search = '') => {
          rows = (await api('attendance-corrections', { search })).corrections;
          $('#coTable').replaceChildren(table([{ key: 'created_at', label: 'When', render: r => fmtDateTime(r.created_at) }, { key: 'attendance_date', label: 'Day', render: r => fmtDate(r.attendance_date) },
            { key: 'student_name', label: 'Student', render: r => `${esc(r.student_name || r.student_code)}<span class="cell-sub">${esc(r.class_name || '')}</span>` },
            { key: 'change', label: 'Change', sort: false, render: r => `${esc(r.before?.status || 'not marked')}${r.before?.is_late ? ' (late)' : ''} → ${esc(r.after?.status || 'removed')}${r.after?.is_late ? ' (late)' : ''}${r.before?.source === 'rfid' ? ` <small class="muted">tap ${fmtTime(r.before.scanned_at)} kept</small>` : ''}` },
            { key: 'reason', label: 'Reason' }, { key: 'actor_name', label: 'By' }], rows, { empty: 'No corrections yet.' }));
        };
        $('#coSearch').addEventListener('input', debounce(e => load(e.target.value).catch(fail), 300));
        $('#coCsv').addEventListener('click', () => download(`attendance-corrections-${isoDay()}.csv`, toCSV(['created_at', 'attendance_date', 'student_code', 'student_name', 'class_name', 'reason', 'actor_name'].map(k => ({ key: k, label: label(k) })),
          rows.map(r => ({ ...r, created_at: fmtDateTime(r.created_at) })))));
        await load();
      }

      onTabs('aTabs', show);
      await show(tab);
    },
  };

  // =====================================================================
  // RFID cards and readers
  // =====================================================================
  views.rfid = {
    title: 'RFID & readers',
    sub: 'Cards, readers, unknown and repeat taps, device errors',
    async render(root) {
      actionsBar('<button class="btn" id="rfRefresh">Refresh</button><button class="btn btn-gold" id="rfAssign">Assign card</button>');
      $('#rfRefresh').addEventListener('click', () => go('rfid'));
      const d = await api('rfid-overview');
      const online = d.devices.filter(v => v.online).length;
      root.innerHTML = `<div class="stats">${[['Readers online', `${online}/${d.devices.length}`], ['Active cards', d.cards.filter(c => c.active).length], ['Students without a card', d.without_card.length],
          ['Unknown cards (14 d)', d.unknown.length], ['Repeat taps today', d.repeats.length], ['Errors (7 d)', d.errors.filter(e => e.result === 'student_unavailable').length]]
          .map(([k, v]) => `<div class="stat" style="cursor:default"><span class="label">${k}</span><span class="value">${typeof v === 'string' ? v : num(v)}</span></div>`).join('')}</div>
        <div class="card"><div class="card-head"><h2>Readers</h2><span class="sub">ESP32 + RC522 readers report every minute; offline after 10 minutes of silence</span></div><div class="card-body flush" id="rfDev"></div></div>
        ${tabsHtml('rfTabs', [['cards', 'Cards'], ['without', 'Students without a card'], ['unknown', 'Unknown cards'], ['repeats', 'Repeat taps today'], ['errors', 'Device errors']], 'cards')}
        <div class="card"><div class="card-body flush" id="rfPane"></div></div>`;
      $('#rfDev').replaceChildren(table([{ key: 'device_id', label: 'Reader', render: v => `<span class="dot ${v.online ? 'on' : 'off'}"></span> <span class="cell-strong">${esc(v.device_id)}</span>` },
        { key: 'online', label: 'Status', render: v => (v.online ? badge('Online', 'ok') : badge('Offline', 'bad')) }, { key: 'last_seen_at', label: 'Last seen', render: v => ago(v.last_seen_at) },
        { key: 'last_scan_at', label: 'Last tap', render: v => fmtDateTime(v.last_scan_at) }, { key: 'taps_today', label: 'Taps today', num: true }, { key: 'queued_scans', label: 'Queued', num: true },
        { key: 'wifi_rssi', label: 'Wi-Fi', num: true, render: v => (v.wifi_rssi ? `${v.wifi_rssi} dBm` : '—') }, { key: 'firmware_version', label: 'Firmware' }], d.devices, { empty: 'No readers have connected yet.', emptyHint: ' See hardware/nexora_rfid_reader to set one up.' }));
      const assign = (student = null, uid = '') => {
        const chosen = new Map(student ? [[String(student.id), student]] : []);
        const m = modal({ title: 'Assign RFID card', body: `<div class="field"><span>Student</span><div id="caPick"></div></div>
          <label class="field"><span>Card UID</span><input id="caUid" maxlength="30" value="${esc(uid)}" style="text-transform:uppercase" placeholder="e.g. 39C38E02"></label>
          <label class="field"><span>Reason</span><input id="caWhy" maxlength="300" value="New card"></label><p class="note">The student's previous card is switched off. A card that belongs to another student is refused.</p>`,
          actions: [{ label: 'Cancel' }, { label: 'Assign', kind: 'gold', onClick: async () => {
            if (chosen.size !== 1) throw new Error('Choose exactly one student.');
            await api('card-replace', { student_id: [...chosen.keys()][0], card_uid: $('#caUid', m.root).value, reason: $('#caWhy', m.root).value });
            toast('Card assigned.');
            go('rfid');
          } }] });
        studentPicker($('#caPick', m.root), chosen);
      };
      $('#rfAssign').addEventListener('click', () => assign());
      const panes = {
        cards: () => table([{ key: 'card_uid', label: 'Card', render: c => `<span class="mono">${esc(c.card_uid)}</span>` }, { key: 'student_name', label: 'Student', render: c => `${esc(c.student_name)}<span class="cell-sub">${esc(c.class_name)}${c.archived ? ' · archived' : ''}</span>` },
          { key: 'active', label: 'Status', render: c => (c.active ? badge('Active', 'ok') : badge('Off', 'muted')) }, { key: 'created_at', label: 'Added', render: c => fmtDate(c.created_at) },
          { key: 'id', label: '', sort: false, render: c => `<div class="actions"><button class="btn btn-sm" data-card="${c.id}" data-on="${c.active ? 0 : 1}">${c.active ? 'Deactivate (lost)' : 'Reactivate'}</button></div>` }],
          d.cards, { empty: 'No cards registered yet.' }),
        without: () => table([{ key: 'student_name', label: 'Student' }, { key: 'student_code', label: 'Code', render: s => `<span class="mono">${esc(s.student_code)}</span>` }, { key: 'class_name', label: 'Class' },
          { key: 'id', label: '', sort: false, render: s => `<button class="btn btn-sm" data-give="${s.id}">Assign card</button>` }], d.without_card, { empty: 'Every student has an active card.' }),
        unknown: () => table([{ key: 'card_uid', label: 'Card', render: c => `<span class="mono">${esc(c.card_uid)}</span>` }, { key: 'taps', label: 'Taps', num: true }, { key: 'device_id', label: 'Reader' },
          { key: 'last_tap', label: 'Last tap', render: c => fmtDateTime(c.last_tap) }, { key: 'x', label: '', sort: false, render: c => `<button class="btn btn-sm" data-uid="${esc(c.card_uid)}">Assign to a student</button>` }], d.unknown, { empty: 'No unknown cards in the last 14 days.' }),
        repeats: () => table([{ key: 'scanned_at', label: 'Time', render: e => fmtTime(e.scanned_at) }, { key: 'student_name', label: 'Student', render: e => `${esc(e.student_name || '—')}<span class="cell-sub">${esc(e.class_name || '')}</span>` },
          { key: 'card_uid', label: 'Card', render: e => `<span class="mono">${esc(e.card_uid)}</span>` }, { key: 'device_id', label: 'Reader' }], d.repeats, { empty: 'No repeat taps today.', emptyHint: ' A repeat tap never creates a second attendance record.' }),
        errors: () => table([{ key: 'scanned_at', label: 'When', render: e => fmtDateTime(e.scanned_at) }, { key: 'result', label: 'Problem', render: e => tapBadge(e.result) }, { key: 'card_uid', label: 'Card', render: e => `<span class="mono">${esc(e.card_uid)}</span>` },
          { key: 'student_name', label: 'Student', render: e => esc(e.student_name || '—') }, { key: 'device_id', label: 'Reader' }], d.errors, { empty: 'No reader errors in the last 7 days.' }),
      };
      const show = t => {
        $('#rfPane').replaceChildren(panes[t]());
        $$('[data-card]', root).forEach(b => b.addEventListener('click', async () => {
          const on = b.dataset.on === '1';
          const ok = await confirmDialog({ title: on ? 'Reactivate card?' : 'Deactivate card?', confirm: on ? 'Reactivate' : 'Deactivate', danger: !on, text: on ? 'The card marks attendance again (the student\'s other cards are switched off).' : 'Taps with this card will no longer mark attendance. Use this for lost cards.' });
          if (!ok) return;
          try { await api('card-active', { id: b.dataset.card, active: on }); toast(on ? 'Card reactivated.' : 'Card deactivated.'); go('rfid'); } catch (error) { fail(error); }
        }));
        $$('[data-give]', root).forEach(b => b.addEventListener('click', () => assign(d.without_card.find(s => String(s.id) === b.dataset.give))));
        $$('[data-uid]', root).forEach(b => b.addEventListener('click', () => assign(null, b.dataset.uid)));
      };
      onTabs('rfTabs', show);
      show('cards');
    },
  };

  // =====================================================================
  // Academics
  // =====================================================================
  views.academics = {
    title: 'Academics',
    sub: 'Performance, marks, assignments, classes, subjects and academic years',
    async render(root, params) {
      const allTabs = [['performance', 'Performance'], ['marks', 'Marks'], ['assignments', 'Assignments'], ['classes', 'Classes & divisions'], ['subjects', 'Subjects'], ['years', 'Academic years']]
        .filter(([k]) => !PH.legacy || (PH.staff ? ['performance', 'marks', 'assignments'] : ['assignments', 'classes']).includes(k));
      let tab = allTabs.some(([k]) => k === params.tab) ? params.tab : allTabs[0][0];
      root.innerHTML = tabsHtml('acTabs', allTabs, tab) + '<div id="acPane" style="display:grid;gap:18px"></div>';
      const pane = () => $('#acPane');
      const show = async t => {
        tab = t;
        actionsBar('');
        pane().innerHTML = `<div class="card">${loading()}</div>`;
        try { await ({ performance, marks, assignments, classes, subjects, years })[t](); } catch (error) { pane().innerHTML = `<div class="card">${emptyState('Could not load.', ' ' + error.message)}</div>`; }
      };
      const lk = await lookups(true);
      const f = { from: isoDay(-365), to: isoDay(), class_name: '', subject: '', exam_name: '', threshold: 40 };

      async function performance() {
        const d = await api('academics', f);
        pane().innerHTML = `<div class="card"><div class="card-body"><div class="filters">
            <label class="field"><span>From</span><input type="date" id="pfFrom" value="${f.from}"></label><label class="field"><span>To</span><input type="date" id="pfTo" value="${f.to}"></label>
            <label class="field" ${PH.staff ? 'hidden' : ''}><span>Class</span><select id="pfClass">${options(lk.classes, f.class_name, { blank: 'All classes' })}</select></label>
            <label class="field"><span>Subject</span><select id="pfSubject">${options(lk.subjects, f.subject, { blank: 'All subjects' })}</select></label>
            <label class="field"><span>Exam</span><select id="pfExam">${options(d.exams || [], f.exam_name, { blank: 'All exams' })}</select></label>
            <label class="field"><span>Needs support below</span><input type="number" id="pfThr" min="1" max="99" value="${f.threshold}"></label></div></div></div>
          <div class="stats">${[['Marks recorded', num(d.summary?.marks)], ['Students assessed', num(d.summary?.students)], ['Average', fmtPct(d.summary?.average)], ['Pass rate', fmtPct(d.summary?.pass_rate)],
            ['Highest', fmtPct(d.summary?.highest)], ['Lowest', fmtPct(d.summary?.lowest)]].map(([k, v]) => `<div class="stat" style="cursor:default"><span class="label">${k}</span><span class="value">${v}</span></div>`).join('')}</div>
          <div class="grid g3"><div class="card"><div class="card-head"><h2>By subject</h2></div><div class="card-body">${hbars(d.by_subject.map(s => ({ label: s.subject, value: Number(s.average) })))}</div></div>
            <div class="card"><div class="card-head"><h2>Class averages</h2></div><div class="card-body">${hbars(d.by_class.map(s => ({ label: s.class_name, value: Number(s.average) })))}</div></div>
            <div class="card"><div class="card-head"><h2>Distribution</h2></div><div class="card-body flush">${barChart(d.distribution.map(x => ({ label: x.label, marks: x.marks })), [{ key: 'marks', label: 'Marks in band', color: 'var(--c1)' }], { height: 190 })}</div></div></div>
          <div class="grid g2"><div class="card"><div class="card-head"><h2>Students who need academic support</h2><span class="sub">Average below ${f.threshold}%</span></div><div class="card-body flush" id="pfSupport"></div></div>
            <div class="card"><div class="card-head"><h2>Top performers</h2></div><div class="card-body flush" id="pfTop"></div></div></div>
          <div class="card"><div class="card-head"><h2>Progress by exam</h2></div><div class="card-body flush" id="pfExams"></div></div>`;
        const cols = [{ key: 'student_name', label: 'Student', render: r => `${esc(r.student_name)}<span class="cell-sub">${esc(r.class_name)}</span>` }, { key: 'average', label: 'Average', num: true, value: r => Number(r.average), render: r => fmtPct(r.average) }, { key: 'marks', label: 'Marks', num: true }];
        $('#pfSupport').replaceChildren(table([...cols, { key: 'weakest_subject', label: 'Weakest subject' }], d.support, { empty: 'No student is below the threshold.', onRow: r => studentProfile(r.id) }));
        $('#pfTop').replaceChildren(table(cols, d.top, { empty: 'No marks yet.', onRow: r => studentProfile(r.id) }));
        $('#pfExams').replaceChildren(table([{ key: 'exam_name', label: 'Exam' }, { key: 'first_date', label: 'Date', render: r => fmtDate(r.first_date) }, { key: 'marks', label: 'Marks', num: true },
          { key: 'average', label: 'Average', num: true, value: r => Number(r.average), render: r => fmtPct(r.average) }], d.by_exam, { empty: 'No exams in this period.' }));
        [['#pfFrom', 'from'], ['#pfTo', 'to'], ['#pfClass', 'class_name'], ['#pfSubject', 'subject'], ['#pfExam', 'exam_name'], ['#pfThr', 'threshold']].forEach(([s, k]) => $(s).addEventListener('change', e => { f[k] = e.target.value; show('performance'); }));
      }

      async function marks() {
        actionsBar('<button class="btn" id="mkCsv">Export CSV</button><button class="btn btn-gold" id="mkAdd">+ Add mark</button>');
        const st = { search: '', class_name: '', subject: '', exam_name: '', offset: 0, limit: 100 };
        pane().innerHTML = `<div class="card"><div class="card-body"><div class="filters"><label class="field grow"><span>Search</span><input type="search" id="mkSearch" placeholder="Student, code or exam"></label>
          <label class="field"><span>Class</span><select id="mkClass">${options(lk.classes, '', { blank: 'All classes' })}</select></label>
          <label class="field"><span>Subject</span><select id="mkSubject">${options(lk.subjects, '', { blank: 'All subjects' })}</select></label></div></div></div>
          <div class="card"><div class="card-head"><h2>Marks</h2><span class="sub">Click a mark to correct it. Changes need a reason and are audited.</span></div><div class="card-body flush" id="mkTable"></div><div class="pager" id="mkPager"></div></div>`;
        let rows = [];
        const load = async () => {
          const d = await api('marks-list', st);
          rows = d.marks;
          $('#mkTable').replaceChildren(table([{ key: 'assessed_on', label: 'Date', render: r => fmtDate(r.assessed_on) }, { key: 'student_name', label: 'Student', render: r => `${esc(r.student_name)}<span class="cell-sub">${esc(r.class_name)}</span>` },
            { key: 'exam_name', label: 'Exam' }, { key: 'subject', label: 'Subject' }, { key: 'marks_obtained', label: 'Marks', num: true, render: r => `${num(r.marks_obtained)} / ${num(r.marks_total)}` },
            { key: 'percent', label: '%', num: true, value: r => Number(r.percent), render: r => fmtPct(r.percent) }, { key: 'entered_by', label: 'Entered by' }], rows, { empty: 'No marks match.', onRow: r => markForm(r, load) }));
          $('#mkPager').innerHTML = `<span>${d.total ? `${st.offset + 1}–${st.offset + rows.length} of ${d.total}` : ''}</span><span><button class="btn btn-sm" id="mkPrev" ${st.offset ? '' : 'disabled'}>Previous</button> <button class="btn btn-sm" id="mkNext" ${st.offset + rows.length < d.total ? '' : 'disabled'}>Next</button></span>`;
          $('#mkPrev').addEventListener('click', () => { st.offset = Math.max(0, st.offset - st.limit); load().catch(fail); });
          $('#mkNext').addEventListener('click', () => { st.offset += st.limit; load().catch(fail); });
        };
        $('#mkSearch').addEventListener('input', debounce(e => { st.search = e.target.value; st.offset = 0; load().catch(fail); }, 300));
        $('#mkClass').addEventListener('change', e => { st.class_name = e.target.value; st.offset = 0; load().catch(fail); });
        $('#mkSubject').addEventListener('change', e => { st.subject = e.target.value; st.offset = 0; load().catch(fail); });
        $('#mkAdd').addEventListener('click', () => markForm(null, load));
        $('#mkCsv').addEventListener('click', () => download(`marks-${isoDay()}.csv`, toCSV(['assessed_on', 'class_name', 'student_code', 'student_name', 'exam_name', 'subject', 'marks_obtained', 'marks_total', 'percent', 'entered_by'].map(k => ({ key: k, label: label(k) })), rows)));
        await load();
      }

      function markForm(r, reload) {
        const chosen = new Map(r ? [[String(r.student_id), { id: r.student_id, student_name: r.student_name, class_name: r.class_name }]] : []);
        const m = modal({ title: r ? 'Correct mark' : 'Add mark', body: `<div class="form-grid"><div class="field full"><span>Student</span><div id="mfPick"></div></div>
            <label class="field"><span>Exam</span><input id="mfExam" maxlength="120" value="${esc(r?.exam_name || '')}"></label>
            <label class="field"><span>Subject</span><select id="mfSubject">${options(lk.subjects, r?.subject, { blank: 'Choose' })}</select></label>
            <label class="field"><span>Marks obtained</span><input id="mfGot" type="number" step="0.01" min="0" value="${esc(r?.marks_obtained ?? '')}"></label>
            <label class="field"><span>Maximum marks</span><input id="mfTotal" type="number" step="0.01" min="1" value="${esc(r?.marks_total ?? '')}"></label>
            <label class="field"><span>Date</span><input id="mfOn" type="date" value="${esc(r?.assessed_on || isoDay())}"></label>
            ${r ? '<label class="field full"><span>Reason for the change (required)</span><input id="mfWhy" maxlength="300"></label>' : ''}</div>`,
          actions: [...(r ? [{ label: 'Delete', kind: 'danger', onClick: async () => {
            const ok = await confirmDialog({ title: 'Delete this mark?', danger: true, confirm: 'Delete', reason: 'required', text: 'The mark is removed. The deletion is recorded in the audit trail.' });
            if (!ok) return false;
            await api('mark-delete', { id: r.id, reason: ok.reason });
            toast('Mark deleted.');
            reload();
          } }] : []), { label: 'Cancel' }, { label: 'Save', kind: 'gold', onClick: async () => {
            if (chosen.size !== 1) throw new Error('Choose one student.');
            await api('mark-save', { id: r?.id || '', student_id: [...chosen.keys()][0], exam_name: $('#mfExam', m.root).value, subject: $('#mfSubject', m.root).value,
              marks_obtained: $('#mfGot', m.root).value, marks_total: $('#mfTotal', m.root).value, assessed_on: $('#mfOn', m.root).value, reason: $('#mfWhy', m.root)?.value || '' });
            toast('Mark saved.');
            reload();
          } }] });
        studentPicker($('#mfPick', m.root), chosen);
      }

      async function assignments() {
        const d = await api('assignment-completion', {});
        pane().innerHTML = `<div class="grid g2"><div class="card"><div class="card-head"><h2>Completion by class</h2><span class="sub">${fmtDate(d.from)} – ${fmtDate(d.to)}</span></div><div class="card-body">
            ${hbars(d.by_class.map(c => ({ label: `${c.class_name} (${c.overdue} overdue)`, value: pct(c.completed, c.assigned) })))}</div></div>
          <div class="card"><div class="card-head"><h2>Students behind</h2></div><div class="card-body flush" id="asBehind"></div></div></div>
          <div class="card"><div class="card-head"><h2>Assignments</h2><span class="sub">Set by teachers in the Teacher portal</span></div><div class="card-body flush" id="asList"></div></div>`;
        $('#asBehind').replaceChildren(table([{ key: 'student_name', label: 'Student', render: r => `${esc(r.student_name)}<span class="cell-sub">${esc(r.class_name)}</span>` }, { key: 'pending', label: 'Not done', num: true }, { key: 'assigned', label: 'Assigned', num: true }],
          d.behind, { empty: 'Everyone is up to date.', onRow: r => studentProfile(r.id) }));
        $('#asList').replaceChildren(table([{ key: 'due_date', label: 'Due', render: r => fmtDate(r.due_date) }, { key: 'title', label: 'Assignment', render: r => `${esc(r.title)}<span class="cell-sub">${esc(r.subject || '')} · ${esc(r.target_code)}</span>` },
          { key: 'set_by', label: 'Set by' }, { key: 'rate', label: 'Completed', num: true, value: r => pct(r.completed, r.assigned), render: r => `${r.completed}/${r.assigned} (${fmtPct(pct(r.completed, r.assigned))})` }],
          d.assignments, { empty: 'No assignments in this period.', onRow: async r => {
            const x = await api('assignment-detail', { id: r.id });
            const mm = modal({ title: x.assignment.title, wide: true, body: '' });
            $('.modal-body', mm.root).replaceChildren(table([{ key: 'student_name', label: 'Student', render: s => `${esc(s.student_name)}<span class="cell-sub">${esc(s.class_name)}</span>` },
              { key: 'status', label: 'Status', render: s => badge(s.status, s.status === 'Completed' ? 'ok' : s.status === 'Not Completed' ? 'bad' : 'muted') }, { key: 'student_note', label: 'Note' }], x.students));
          } }));
      }

      async function classes() {
        actionsBar('<button class="btn btn-gold" id="clAdd">+ Add class</button>');
        const d = await api('classes-list');
        pane().innerHTML = `<div class="card"><div class="card-head"><h2>Classes and divisions</h2></div><div class="card-body flush" id="clTable"></div></div>`;
        const form = c => {
          const m = modal({ title: c ? `Edit ${c.name}` : 'Add class', body: `<div class="form-grid"><label class="field full"><span>Class name</span><input id="clName" maxlength="60" value="${esc(c?.name || '')}"><small>Renaming moves every student, assignment and announcement of the class.</small></label>
            <label class="field"><span>Grade</span><input id="clGrade" maxlength="20" value="${esc(c?.grade || '')}"></label><label class="field"><span>Division</span><input id="clDiv" maxlength="20" value="${esc(c?.division || '')}"></label>
            <label class="field full"><span>Class teacher</span><select id="clTeacher">${options(d.teachers.map(t => ({ value: t.id, label: t.full_name })), c?.class_teacher_id, { blank: 'None' })}</select></label></div>`,
            actions: [...(c ? [{ label: 'Remove', kind: 'danger', onClick: async () => { await api('class-delete', { name: c.name }); toast('Class removed.'); PH.resetLookups(); show('classes'); } }] : []),
              { label: 'Cancel' }, { label: 'Save', kind: 'gold', onClick: async () => {
                await api('class-save', { name: $('#clName', m.root).value, rename_from: c?.name || '', grade: $('#clGrade', m.root).value, division: $('#clDiv', m.root).value, class_teacher_id: $('#clTeacher', m.root).value });
                toast('Class saved.');
                PH.resetLookups();
                show('classes');
              } }] });
        };
        $('#clAdd').addEventListener('click', () => form(null));
        $('#clTable').replaceChildren(table([{ key: 'name', label: 'Class', render: c => `<span class="cell-strong">${esc(c.name)}</span>${c.managed ? '' : ' ' + badge('From student records', 'muted')}` }, { key: 'grade', label: 'Grade' },
          { key: 'division', label: 'Division' }, { key: 'class_teacher', label: 'Class teacher' }, { key: 'students', label: 'Students', num: true },
          { key: 'x', label: '', sort: false, render: c => `<button class="btn btn-sm" data-open="${esc(c.name)}">Students</button>` }], d.classes, { empty: 'No classes yet.', onRow: form }));
        $$('[data-open]', pane()).forEach(b => b.addEventListener('click', () => go('students', { class_name: b.dataset.open })));
      }

      async function subjects() {
        actionsBar('<button class="btn btn-gold" id="sjAdd">+ Add subject</button>');
        const d = await api('subjects-list');
        pane().innerHTML = `<div class="card"><div class="card-head"><h2>Subjects</h2></div><div class="card-body flush" id="sjTable"></div></div>`;
        const form = s => {
          const m = modal({ title: s ? `Edit ${s.name}` : 'Add subject', body: `<label class="field"><span>Subject</span><input id="sjName" maxlength="80" value="${esc(s?.name || '')}"></label>
            <label class="field"><span>Short code (optional)</span><input id="sjCode" maxlength="20" value="${esc(s?.code || '')}" style="text-transform:uppercase"></label>`,
            actions: [...(s ? [{ label: 'Remove', kind: 'danger', onClick: async () => { await api('subject-delete', { name: s.name }); toast('Subject removed.'); PH.resetLookups(); show('subjects'); } }] : []),
              { label: 'Cancel' }, { label: 'Save', kind: 'gold', onClick: async () => { await api('subject-save', { name: $('#sjName', m.root).value, code: $('#sjCode', m.root).value, rename_from: s?.name || '' }); toast('Subject saved.'); PH.resetLookups(); show('subjects'); } }] });
        };
        $('#sjAdd').addEventListener('click', () => form(null));
        $('#sjTable').replaceChildren(table([{ key: 'name', label: 'Subject' }, { key: 'code', label: 'Code' }, { key: 'teachers', label: 'Teachers', num: true }, { key: 'marks', label: 'Marks recorded', num: true }], d.subjects, { empty: 'No subjects yet.', onRow: form }));
      }

      async function years() {
        actionsBar('<button class="btn btn-gold" id="yrAdd">+ Add academic year</button>');
        const d = await api('years-list');
        pane().innerHTML = `<div class="card"><div class="card-head"><h2>Academic years</h2></div><div class="card-body flush" id="yrTable"></div></div>`;
        const form = y => {
          const m = modal({ title: y ? `Edit ${y.name}` : 'Add academic year', body: `<div class="form-grid"><label class="field full"><span>Name</span><input id="yrName" maxlength="40" placeholder="2026-27" value="${esc(y?.name || '')}"></label>
            <label class="field"><span>Starts</span><input id="yrStart" type="date" value="${esc(y?.starts_on || '')}"></label><label class="field"><span>Ends</span><input id="yrEnd" type="date" value="${esc(y?.ends_on || '')}"></label>
            <label class="check full"><input type="checkbox" id="yrCur" ${y?.is_current ? 'checked' : ''}> This is the current academic year</label></div>`,
            actions: [...(y ? [{ label: 'Remove', kind: 'danger', onClick: async () => { await api('year-delete', { id: y.id }); toast('Academic year removed.'); show('years'); } }] : []),
              { label: 'Cancel' }, { label: 'Save', kind: 'gold', onClick: async () => { await api('year-save', { id: y?.id || '', name: $('#yrName', m.root).value, starts_on: $('#yrStart', m.root).value, ends_on: $('#yrEnd', m.root).value, is_current: $('#yrCur', m.root).checked }); toast('Academic year saved.'); PH.resetLookups(); show('years'); } }] });
        };
        $('#yrAdd').addEventListener('click', () => form(null));
        $('#yrTable').replaceChildren(table([{ key: 'name', label: 'Year', render: y => `${esc(y.name)} ${y.is_current ? badge('Current', 'gold') : ''}` }, { key: 'starts_on', label: 'Starts', render: y => fmtDate(y.starts_on) },
          { key: 'ends_on', label: 'Ends', render: y => fmtDate(y.ends_on) }], d.years, { empty: 'No academic years yet.', onRow: form }));
      }

      onTabs('acTabs', show);
      await show(tab);
    },
  };

  // =====================================================================
  // Examinations
  // =====================================================================
  async function examForm(e = null) {
    const lk = await lookups();
    const m = modal({
      title: e ? `Edit ${e.title} – ${e.subject}` : 'Create examination', wide: true,
      body: `<div class="form-grid"><label class="field"><span>Exam name</span><input id="exTitle" maxlength="160" placeholder="Term 1" value="${esc(e?.title || '')}"></label>
        <label class="field"><span>Subject</span><select id="exSubject">${options(lk.subjects, e?.subject, { blank: 'Choose' })}</select></label>
        <label class="field"><span>Date and time</span><input id="exAt" type="datetime-local" value="${esc(localInput(e?.starts_at))}"></label>
        <label class="field"><span>Duration (minutes)</span><input id="exMin" type="number" min="5" max="600" value="${esc(e?.duration_minutes || 60)}"></label>
        <label class="field"><span>Maximum marks</span><input id="exMax" type="number" min="1" max="1000" step="0.01" value="${esc(e?.max_marks || 100)}"></label>
        <label class="field"><span>Academic year</span><select id="exYear">${options(lk.years.map(y => y.name), e?.academic_year || lk.years.find(y => y.is_current)?.name, { blank: '—' })}</select></label>
        <div class="field full"><span>Classes</span>${chipOptions('exClasses', lk.classes, e?.class_names || [])}</div>
        <label class="field full"><span>Instructions for students</span><textarea id="exNotes" maxlength="4000" rows="3">${esc(e?.instructions || '')}</textarea></label>
        <label class="check full"><input type="checkbox" id="exAnnounce" ${e ? '' : 'checked'}> When published, announce the date to students and parents of these classes</label></div>
        <p class="note">${PH.staff ? 'Teacher sign-in mode: marks are visible to students as soon as they are saved. Holding results arrives with the server update.' : 'Results of this exam stay hidden from students and parents until you publish them.'}</p>`,
      actions: [{ label: 'Cancel' }, { label: 'Save as draft', onClick: () => save('draft') }, { label: 'Save and publish', kind: 'gold', onClick: () => save('published') }],
    });
    async function save(status) {
      const at = $('#exAt', m.root).value;
      const r = await api('exam-save', { id: e?.id || '', title: $('#exTitle', m.root).value, subject: $('#exSubject', m.root).value, starts_at: at ? NexoraTime.fromInput(at) : '',
        duration_minutes: $('#exMin', m.root).value, max_marks: $('#exMax', m.root).value, academic_year: $('#exYear', m.root).value, class_names: checkedValues(m.root, 'exClasses'),
        instructions: $('#exNotes', m.root).value, status, announce: $('#exAnnounce', m.root).checked });
      toast(`Exam ${status === 'published' ? 'published' : 'saved as draft'} for ${r.students} student${r.students === 1 ? '' : 's'}.`);
      if (PH.current === 'exams') go('exams');
    }
  }
  PH.examForm = examForm;

  async function examResults(id) {
    const m = modal({ title: 'Results', wide: true, body: loading(5) });
    const load = async () => {
      const d = await api('exam-results', { id });
      const e = d.exam;
      $('.modal-head h2', m.root).textContent = `${e.title} – ${e.subject}`;
      const body = $('.modal-body', m.root);
      body.innerHTML = `<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">${statusBadge(e.status)} ${e.results_status === 'published' ? badge('Results published', 'ok') : e.results_status === 'pending' ? badge('Results held', 'warn') : ''}
          <span class="muted">${fmtDateTime(e.starts_at)} · max ${num(e.max_marks)} · ${esc((e.class_names || []).join(', '))}</span><span style="flex:1"></span>
          <button class="btn btn-sm" data-x="csv">CSV</button><button class="btn btn-sm" data-x="pdf">PDF</button>
          ${e.results_status === 'not_applicable' ? '' : e.results_status === 'published' ? '<button class="btn btn-sm" data-x="hold">Hold results</button>' : '<button class="btn btn-sm btn-gold" data-x="publish">Approve & publish results</button>'}</div>
        <div class="stats">${[['Students', d.stats.students], ['Marks entered', d.stats.entered], ['Average', fmtPct(d.stats.average)], ['Highest', fmtPct(d.stats.highest)], ['Lowest', fmtPct(d.stats.lowest)], ['Passed (40%+)', d.stats.passed]]
          .map(([k, v]) => `<div class="stat" style="cursor:default"><span class="label">${k}</span><span class="value">${typeof v === 'string' ? v : num(v)}</span></div>`).join('')}</div>
        <div class="table-wrap"><table><thead><tr><th>Student</th><th>Class</th><th class="num">Marks (of ${num(e.max_marks)})</th><th class="num">%</th></tr></thead><tbody>
          ${d.results.map(r => `<tr><td>${esc(r.student_name)}<span class="cell-sub mono">${esc(r.student_code)}</span></td><td>${esc(r.class_name)}</td>
            <td class="num"><input type="number" step="0.01" min="0" max="${esc(e.max_marks)}" data-sid="${r.student_id}" value="${esc(r.marks_obtained ?? '')}" style="width:110px;text-align:right"></td><td class="num">${fmtPct(r.percent)}</td></tr>`).join('') || `<tr><td colspan="4">${emptyState('No students take this exam.')}</td></tr>`}
        </tbody></table></div><p class="muted">Leave a box empty for no mark. Marks above the maximum are refused.</p>
        <div style="display:flex;justify-content:flex-end"><button class="btn btn-gold" data-x="save">Save marks</button></div>`;
      const cols = ['class_name', 'student_code', 'student_name', 'marks_obtained', 'marks_total', 'percent'].map(k => ({ key: k, label: label(k) }));
      $$('[data-x]', body).forEach(b => b.addEventListener('click', async () => {
        try {
          const x = b.dataset.x;
          if (x === 'csv') download(`results-${e.title}-${e.subject}.csv`.replace(/\s+/g, '-'), toCSV(cols, d.results));
          if (x === 'pdf') printDocument(`Results: ${e.title} – ${e.subject}`, `${fmtDate(e.starts_at)} · ${(e.class_names || []).join(', ')} · average ${fmtPct(d.stats.average)}`, printTable(cols, d.results));
          if (x === 'save') {
            const marks = $$('[data-sid]', body).map(i => ({ student_id: i.dataset.sid, marks_obtained: i.value.trim() }))
              .filter(mk => { const old = d.results.find(r => String(r.student_id) === mk.student_id)?.marks_obtained; return String(old ?? '') !== mk.marks_obtained && !(old !== null && old !== undefined && Number(old) === Number(mk.marks_obtained) && mk.marks_obtained !== ''); });
            if (!marks.length) return toast('No changes to save.', 'warn');
            const r = await api('exam-marks-save', { id, marks });
            toast(`${r.saved} mark${r.saved === 1 ? '' : 's'} saved${r.cleared ? `, ${r.cleared} cleared` : ''}.`);
            load();
          }
          if (x === 'publish' || x === 'hold') {
            const pub = x === 'publish';
            const ok = await confirmDialog({ title: pub ? 'Publish these results?' : 'Hold these results?', confirm: pub ? 'Publish results' : 'Hold results',
              text: pub ? `Students and parents will see the marks of ${d.stats.entered} student(s), and get a phone notification where they turned notifications on.` : 'Students and parents will no longer see these marks until you publish them again.' });
            if (!ok) return;
            const r = await api('exam-results-publish', { id, publish: pub });
            toast(pub ? `Results published${r.push_result?.sent ? `; ${r.push_result.sent} notification(s) sent` : ''}.` : 'Results held.');
            load();
            if (PH.current === 'exams') go('exams');
          }
        } catch (error) { fail(error); }
      }));
    };
    try { await load(); } catch (error) { m.error(error.message); }
  }

  views.exams = {
    title: 'Examinations',
    sub: 'Schedules, classes, marks, approval and publication of results',
    async render(root) {
      actionsBar('<button class="btn btn-gold" id="exAdd">+ Create exam</button>');
      $('#exAdd').addEventListener('click', () => examForm());
      const lk = await lookups();
      const st = { search: '', status: '', class_name: '' };
      root.innerHTML = `<div class="card"><div class="card-body"><div class="filters"><label class="field grow"><span>Search</span><input type="search" id="exSearch" placeholder="Exam or subject"></label>
        <label class="field"><span>Status</span><select id="exStatus">${options([{ value: 'draft', label: 'Draft' }, { value: 'published', label: 'Published' }, { value: 'cancelled', label: 'Cancelled' }, { value: 'held', label: 'Results held' }], '', { blank: 'All' })}</select></label>
        <label class="field"><span>Class</span><select id="exClass">${options(lk.classes, '', { blank: 'All classes' })}</select></label></div></div></div>
        <div class="card"><div class="card-head"><h2>Examinations</h2><span class="sub">Teacher-created exams also appear here</span></div><div class="card-body flush" id="exTable">${loading()}</div></div>`;
      const load = async () => {
        const { exams } = await api('exams-list', st);
        $('#exTable').replaceChildren(table([
          { key: 'starts_at', label: 'Date', render: e => `${fmtDate(e.starts_at)}<span class="cell-sub">${fmtTime(e.starts_at)} · ${e.duration_minutes} min</span>` },
          { key: 'title', label: 'Exam', render: e => `<span class="cell-strong">${esc(e.title)} – ${esc(e.subject)}</span><span class="cell-sub">${esc((e.class_names || []).join(', ') || 'Chosen students')}${e.created_by_role === 'teacher' ? ' · by a teacher' : ''}</span>` },
          { key: 'students', label: 'Students', num: true }, { key: 'marks_entered', label: 'Marks in', num: true },
          { key: 'status', label: 'Schedule', render: e => statusBadge(e.status) },
          { key: 'results_status', label: 'Results', render: e => (e.results_status === 'not_applicable' ? badge('Released with marks', 'muted') : e.results_status === 'pending' ? badge('Held', 'warn') : badge('Published', 'ok')) },
          { key: 'id', label: '', sort: false, render: e => `<div class="actions"><button class="btn btn-sm" data-ex="results" data-id="${e.id}">Results</button><button class="btn btn-sm" data-ex="more" data-id="${e.id}">More</button></div>` },
        ], exams, { empty: 'No examinations yet.', emptyHint: ' Create one to schedule it for classes.', onRow: e => examResults(e.id) }));
        $$('[data-ex]', $('#exTable')).forEach(b => b.addEventListener('click', () => {
          const e = exams.find(x => x.id === b.dataset.id);
          if (b.dataset.ex === 'results') return examResults(e.id);
          const mm = modal({ title: `${e.title} – ${e.subject}`, body: `<p>${statusBadge(e.status)} ${fmtDateTime(e.starts_at)}</p>`, actions: [
            { label: 'Edit', onClick: () => examForm(e) },
            ...(e.status !== 'published' ? [{ label: 'Publish date', kind: 'gold', onClick: async () => { await api('exam-status', { id: e.id, status: 'published', announce: true }); toast('Exam published and announced.'); load(); } }] : [{ label: 'Back to draft', onClick: async () => { await api('exam-status', { id: e.id, status: 'draft' }); toast('Exam moved to draft.'); load(); } }]),
            ...(e.status !== 'cancelled' ? [{ label: 'Cancel exam', kind: 'danger', onClick: async () => { const ok = await confirmDialog({ title: 'Cancel this exam?', danger: true, confirm: 'Cancel exam', text: 'Students and parents of these classes are told it is cancelled.' }); if (!ok) return false; await api('exam-status', { id: e.id, status: 'cancelled', announce: true }); toast('Exam cancelled.'); load(); } }] : []),
            { label: 'Delete', kind: 'danger', onClick: async () => { const ok = await confirmDialog({ title: 'Delete this exam?', danger: true, confirm: 'Delete', typed: 'DELETE', text: 'The exam is removed from the schedule. Entered marks are kept.' }); if (!ok) return false; await api('exam-delete', { id: e.id }); toast('Exam deleted.'); load(); } },
          ] });
          void mm;
        }));
      };
      $('#exSearch').addEventListener('input', debounce(e => { st.search = e.target.value; load().catch(fail); }, 300));
      $('#exStatus').addEventListener('change', e => { st.status = e.target.value; load().catch(fail); });
      $('#exClass').addEventListener('change', e => { st.class_name = e.target.value; load().catch(fail); });
      await load();
    },
  };

  // =====================================================================
  // Timetable
  // =====================================================================
  views.timetable = {
    title: 'Timetable',
    sub: 'Class and teacher timetables, conflicts and publishing',
    async render(root) {
      const lk = await lookups(true);
      actionsBar((PH.staff ? '' : '<button class="btn" id="ttPublish">Publish drafts</button>') + '<button class="btn btn-gold" id="ttAdd">+ Add period</button>');
      const st = { mode: PH.staff ? 'all' : 'class', class_name: lk.classes[0] || '', teacher_id: '' };
      root.innerHTML = `<div class="card"><div class="card-body"><div class="filters">
          <label class="field"><span>View</span><select id="ttMode">${options(PH.staff ? [{ value: 'all', label: 'Whole school (class timetables arrive with the server update)' }] : [{ value: 'class', label: 'Class timetable' }, { value: 'teacher', label: 'Teacher timetable' }, { value: 'all', label: 'Whole school' }], st.mode)}</select></label>
          <label class="field" id="ttClassF" ${st.mode === 'class' ? '' : 'hidden'}><span>Class</span><select id="ttClass">${options(lk.classes, st.class_name)}</select></label>
          <label class="field" id="ttTeacherF" hidden><span>Teacher</span><select id="ttTeacher">${options(lk.teachers.map(t => ({ value: t.id, label: t.full_name })), '', { blank: 'Choose' })}</select></label></div></div></div>
        <div id="ttConflicts"></div><div class="card"><div class="card-head"><h2 id="ttTitle">Timetable</h2><span class="sub" id="ttSub"></span></div><div class="card-body" id="ttGrid">${loading()}</div></div>`;
      let periods = [];
      const load = async () => {
        const body = st.mode === 'class' ? { class_name: st.class_name } : st.mode === 'teacher' ? { teacher_id: st.teacher_id } : {};
        if (st.mode === 'teacher' && !st.teacher_id) { $('#ttGrid').innerHTML = emptyState('Choose a teacher.'); return; }
        const d = await api('timetable-list', body);
        periods = d.periods;
        $('#ttTitle').textContent = st.mode === 'class' ? `${st.class_name} timetable` : st.mode === 'teacher' ? `${lk.teachers.find(t => t.id === st.teacher_id)?.full_name || ''} timetable` : 'Whole-school timetable';
        $('#ttSub').textContent = `${periods.length} period${periods.length === 1 ? '' : 's'} · ${d.drafts} draft${d.drafts === 1 ? '' : 's'} school-wide (drafts are hidden from students, parents and teachers' views until published)`;
        $('#ttConflicts').innerHTML = d.conflicts.length ? `<div class="card"><div class="card-head"><h2>Scheduling conflicts</h2>${badge(d.conflicts.length, 'bad')}</div><div class="card-body" style="display:grid;gap:8px">
          ${d.conflicts.map(c => `<div class="alert bad">${esc(label(c.kind))} conflict · <b>${esc(c.who)}</b> · ${esc(c.day_of_week)}: ${esc(c.a_title)} ${hhmm(c.a_start)}–${hhmm(c.a_end)} overlaps ${esc(c.b_title)} ${hhmm(c.b_start)}–${hhmm(c.b_end)}</div>`).join('')}</div></div>` : '';
        const used = DAYS.filter(dn => periods.some(p => p.day_of_week === dn) || DAYS.indexOf(dn) < 5);
        $('#ttGrid').innerHTML = `<div class="tt-grid">${used.map(dn => `<div class="tt-day"><h3>${dn}</h3>${periods.filter(p => p.day_of_week === dn).map(p => `<button class="tt-period ${p.published ? '' : 'draft'} ${p.class_name ? '' : 'school'}" data-p="${p.id}">
            <strong>${hhmm(p.start_time)}–${hhmm(p.end_time)} ${esc(p.title)}</strong><small>${esc([p.class_name || 'Whole school', p.teacher_name, p.room].filter(Boolean).join(' · '))}</small>${p.published ? '' : '<small>Draft</small>'}</button>`).join('') || '<small class="muted">No periods</small>'}</div>`).join('')}</div>`;
        $$('[data-p]', $('#ttGrid')).forEach(b => b.addEventListener('click', () => periodForm(periods.find(p => p.id === b.dataset.p))));
      };
      const periodForm = p => {
        const m = modal({ title: p ? 'Edit period' : 'Add period', wide: true, body: `<div class="form-grid">
            <label class="field"><span>Day</span><select id="pfDay">${options(DAYS, p?.day_of_week || 'Monday')}</select></label>
            <label class="field"><span>Type</span><select id="pfType">${options([{ value: 'class', label: 'Lesson' }, { value: 'study', label: 'Study' }, { value: 'break', label: 'Break' }, { value: 'other', label: 'Other' }], p?.period_type || 'class')}</select></label>
            <label class="field"><span>Starts</span><input id="pfStart" type="time" value="${hhmm(p?.start_time) || '09:00'}"></label><label class="field"><span>Ends</span><input id="pfEnd" type="time" value="${hhmm(p?.end_time) || '09:45'}"></label>
            <label class="field"><span>Subject</span><select id="pfSubj">${options(lk.subjects, p?.subject, { blank: '—' })}</select></label>
            <label class="field"><span>Title</span><input id="pfTitle" maxlength="80" value="${esc(p?.title || '')}" placeholder="Defaults to the subject"></label>
            <label class="field"><span>Class</span><select id="pfClass">${options(lk.classes, p ? p.class_name : (st.mode === 'class' ? st.class_name : ''), { blank: 'Whole school' })}</select></label>
            <label class="field" ${PH.staff ? 'hidden' : ''}><span>Teacher</span><select id="pfTeacher">${options(lk.teachers.filter(t => t.status === 'active' || t.id === p?.teacher_id).map(t => ({ value: t.id, label: t.full_name })), p ? p.teacher_id : st.teacher_id, { blank: 'None' })}</select></label>
            <label class="field"><span>Room</span><input id="pfRoom" maxlength="50" value="${esc(p?.room || '')}"></label><label class="field"><span>Note</span><input id="pfNote" maxlength="140" value="${esc(p?.note || '')}"></label>
            <label class="check full" ${PH.staff ? 'hidden' : ''}><input type="checkbox" id="pfPub" ${p && !p.published ? '' : 'checked'}> Published (visible in the portals). Untick to keep it as a draft.</label></div>`,
          actions: [...(p ? [{ label: 'Delete', kind: 'danger', onClick: async () => { await api('timetable-delete', { id: p.id }); toast('Period removed.'); load(); } }] : []), { label: 'Cancel' },
            { label: 'Save', kind: 'gold', onClick: async () => {
              const subj = $('#pfSubj', m.root).value;
              await api('timetable-save', { id: p?.id || '', day_of_week: $('#pfDay', m.root).value, period_type: $('#pfType', m.root).value, start_time: $('#pfStart', m.root).value, end_time: $('#pfEnd', m.root).value,
                subject: subj, title: $('#pfTitle', m.root).value || subj, class_name: $('#pfClass', m.root).value, teacher_id: $('#pfTeacher', m.root).value, room: $('#pfRoom', m.root).value, note: $('#pfNote', m.root).value,
                published: $('#pfPub', m.root).checked });
              toast('Period saved.');
              load();
            } }] });
      };
      $('#ttAdd').addEventListener('click', () => periodForm(null));
      $('#ttPublish')?.addEventListener('click', async () => {
        const ok = await confirmDialog({ title: 'Publish draft periods?', confirm: 'Publish', text: 'All draft periods become visible in the student, parent and teacher portals. An announcement tells the affected classes.' });
        if (!ok) return;
        try { const r = await api('timetable-publish', { announce: true }); toast(`${r.published} period(s) published.`); load(); } catch (error) { fail(error); }
      });
      $('#ttMode').addEventListener('change', e => { st.mode = e.target.value; $('#ttClassF').hidden = st.mode !== 'class'; $('#ttTeacherF').hidden = st.mode !== 'teacher'; load().catch(fail); });
      $('#ttClass').addEventListener('change', e => { st.class_name = e.target.value; load().catch(fail); });
      $('#ttTeacher').addEventListener('change', e => { st.teacher_id = e.target.value; load().catch(fail); });
      await load();
    },
  };

  // =====================================================================
  // Announcements
  // =====================================================================
  async function announcementForm(a = null) {
    const lk = await lookups();
    const target = a ? (a.student_codes ? 'students' : a.class_names || a.class_name ? 'classes' : 'all') : 'all';
    const chosen = new Map((a?.students || []).map(s => [String(s.id), s]));
    const m = modal({
      title: a ? 'Edit announcement' : 'New announcement', wide: true,
      body: `<div class="form-grid"><label class="field full"><span>Title</span><input id="anTitle" maxlength="160" value="${esc(a?.title || '')}"></label>
        <label class="field full"><span>Message</span><textarea id="anBody" maxlength="5000" rows="5">${esc(a?.body || '')}</textarea></label>
        <div class="field"><span>Who sees it</span><div class="chips">${['students', 'parents', 'teachers'].map(k => `<label class="chip-opt"><input type="checkbox" name="anAud" value="${k}" ${(a?.audience || ['students', 'parents']).includes(k) ? 'checked' : ''}>${label(k)}</label>`).join('')}</div></div>
        <label class="field"><span>Send to</span><select id="anTarget">${options([{ value: 'all', label: 'Everyone in those groups' }, { value: 'classes', label: 'Selected classes' }, { value: 'students', label: 'Selected students (and their parents)' }], target)}</select></label>
        <div class="field full" id="anClasses" ${target === 'classes' ? '' : 'hidden'}><span>Classes</span>${chipOptions('anCls', lk.classes, a?.class_names || (a?.class_name ? [a.class_name] : []))}</div>
        <div class="field full" id="anStudents" ${target === 'students' ? '' : 'hidden'}><span>Students</span><div id="anPick"></div></div>
        <label class="field"><span>Publish from (empty = now)</span><input id="anAt" type="datetime-local" value="${esc(a ? localInput(a.publish_at) : '')}"></label>
        <label class="field"><span>Expires (optional)</span><input id="anUntil" type="datetime-local" value="${esc(localInput(a?.expires_at))}"></label>
        <label class="check"><input type="checkbox" id="anPin" ${a?.pinned ? 'checked' : ''}> Pin to the top</label>
        <label class="check"><input type="checkbox" id="anPush" ${a ? '' : 'checked'}> Send a phone notification when it goes live</label></div>
        <p class="note">Scheduled announcements appear, and send their notification, automatically at the publish time.</p>`,
      actions: [{ label: 'Cancel' }, { label: 'Save draft', onClick: () => save(false) }, { label: 'Publish', kind: 'gold', onClick: () => save(true) }],
    });
    studentPicker($('#anPick', m.root), chosen);
    $('#anTarget', m.root).addEventListener('change', e => { $('#anClasses', m.root).hidden = e.target.value !== 'classes'; $('#anStudents', m.root).hidden = e.target.value !== 'students'; });
    async function save(published) {
      const at = $('#anAt', m.root).value, until = $('#anUntil', m.root).value;
      const r = await api('announcement-save', { id: a?.id || '', title: $('#anTitle', m.root).value, body: $('#anBody', m.root).value, audience: checkedValues(m.root, 'anAud'),
        target: $('#anTarget', m.root).value, class_names: checkedValues(m.root, 'anCls'), student_ids: [...chosen.keys()], publish_at: at ? NexoraTime.fromInput(at) : '',
        expires_at: until ? NexoraTime.fromInput(until) : '', pinned: $('#anPin', m.root).checked, published, push: $('#anPush', m.root).checked });
      const pr = r.push_result;
      toast(!published ? 'Draft saved.' : pr?.sent !== undefined ? `Published · ${pr.sent} of ${pr.devices} device(s) notified.` : pr?.skipped ? `Published. ${pr.skipped}` : pr?.scheduled ? 'Scheduled; the notification goes out when it is published.' : 'Published.', pr?.error ? 'warn' : 'ok');
      if (PH.current === 'announcements') go('announcements');
    }
  }
  PH.announcementForm = announcementForm;

  views.announcements = {
    title: 'Announcements',
    sub: 'Publish, schedule, pin, target and withdraw school announcements',
    async render(root) {
      actionsBar('<button class="btn" data-go-n>Notifications</button><button class="btn btn-gold" id="anAdd">+ New announcement</button>');
      $('#anAdd').addEventListener('click', () => announcementForm());
      $('[data-go-n]').addEventListener('click', () => go('notifications'));
      const d = await api('announcements-list');
      const counts = d.announcements.reduce((acc, a) => { acc[a.state] = (acc[a.state] || 0) + 1; return acc; }, {});
      root.innerHTML = `<div class="stats">${['live', 'scheduled', 'draft', 'expired', 'withdrawn'].map(s => `<div class="stat" style="cursor:default"><span class="label">${label(s)}</span><span class="value">${num(counts[s] || 0)}</span></div>`).join('')}</div>
        <div class="card"><div class="card-head"><h2>All announcements</h2></div><div class="card-body flush" id="anTable"></div></div>`;
      $('#anTable').replaceChildren(table([
        { key: 'title', label: 'Announcement', render: a => `<span class="cell-strong">${a.pinned ? '📌 ' : ''}${esc(a.title)}</span><span class="cell-sub">${esc(a.body.slice(0, 100))}${a.body.length > 100 ? '…' : ''}</span>` },
        { key: 'audience', label: 'Audience', value: a => a.audience.join(','), render: a => `${esc(a.audience.map(label).join(', '))}<span class="cell-sub">${esc(a.student_codes ? `${a.student_codes.length} student(s)` : (a.class_names || (a.class_name ? [a.class_name] : [])).join(', ') || 'Whole school')}</span>` },
        { key: 'publish_at', label: 'Publish', render: a => fmtDateTime(a.publish_at) }, { key: 'expires_at', label: 'Expires', render: a => (a.expires_at ? fmtDateTime(a.expires_at) : '—') },
        { key: 'state', label: 'State', render: a => statusBadge(a.state) },
        { key: 'id', label: '', sort: false, render: a => `<div class="actions">${a.state === 'live' || a.state === 'scheduled' ? `<button class="btn btn-sm" data-w="${a.id}">Withdraw</button>` : ''}<button class="btn btn-sm btn-danger" data-del="${a.id}">Delete</button></div>` },
      ], d.announcements, { empty: 'No announcements yet.', onRow: a => announcementForm(a) }));
      $$('[data-w]', root).forEach(b => b.addEventListener('click', async () => {
        const ok = await confirmDialog({ title: 'Withdraw this announcement?', confirm: 'Withdraw', text: 'It disappears from every portal at once. You can edit and publish it again later.' });
        if (!ok) return;
        try { await api('announcement-withdraw', { id: b.dataset.w }); toast('Announcement withdrawn.'); go('announcements'); } catch (error) { fail(error); }
      }));
      $$('[data-del]', root).forEach(b => b.addEventListener('click', async () => {
        const ok = await confirmDialog({ title: 'Delete this announcement?', danger: true, confirm: 'Delete', text: 'It is removed for good. The deletion is recorded in the audit trail.' });
        if (!ok) return;
        try { await api('announcement-delete', { id: b.dataset.del }); toast('Announcement deleted.'); go('announcements'); } catch (error) { fail(error); }
      }));
    },
  };

  // =====================================================================
  // Notifications
  // =====================================================================
  views.notifications = {
    title: 'Notifications',
    sub: 'Instant phone notifications, delivery history and devices',
    async render(root) {
      const lk = await lookups();
      const d = await api('notifications-overview');
      const devices = Object.fromEntries(d.devices.map(x => [x.role, x.devices]));
      root.innerHTML = `<div class="stats">${[['Student devices', devices.student || 0], ['Parent devices', devices.parent || 0], ['Teacher devices', devices.teacher || 0],
          ['Sent (30 days)', d.totals.sent_30d], ['Delivered rate', fmtPct(d.totals.delivery_rate)], ['Scheduled', d.totals.scheduled]]
          .map(([k, v]) => `<div class="stat" style="cursor:default"><span class="label">${k}</span><span class="value">${typeof v === 'string' ? v : num(v)}</span></div>`).join('')}</div>
        ${d.staff ? '<div class="note"><b>Teacher sign-in mode.</b> Phone notifications go to students and parents who turned them on. Delivery history, teacher notifications and portal notices arrive with the NEXORA server update.</div>' : d.legacy ? '<div class="note"><b>Current-server mode.</b> Notices are posted in the student, parent and teacher portals. Phone notifications, delivery counts and scheduling arrive with the NEXORA server update.</div>' : d.configured ? '' : '<div class="alert warn">Phone notifications are not configured on the server (VAPID keys), so messages are shown in the portals only. See PUSH-NOTIFICATIONS-SETUP.md.</div>'}
        <div class="grid g2"><div class="card"><div class="card-head"><h2>Send a notification</h2></div><div class="card-body"><form class="form-grid" id="ntForm">
            <label class="field full"><span>Title</span><input id="ntTitle" maxlength="80" required></label>
            <label class="field full"><span>Message</span><textarea id="ntBody" maxlength="300" rows="3" required></textarea><small><span id="ntLen">0</span>/300</small></label>
            <div class="field full"><span>Recipients</span><div class="chips">${['students', 'parents', 'teachers'].map(k => `<label class="chip-opt"><input type="checkbox" name="ntAud" value="${k}" ${k !== 'teachers' ? 'checked' : ''}>${label(k)}</label>`).join('')}</div></div>
            <label class="field full"><span>Send to</span><select id="ntTarget">${options([{ value: 'all', label: 'Everyone in those groups' }, { value: 'classes', label: 'Selected classes' }, { value: 'students', label: 'Selected students (and their parents)' }], 'all')}</select></label>
            <div class="field full" id="ntClasses" hidden><span>Classes</span>${chipOptions('ntCls', lk.classes)}</div>
            <div class="field full" id="ntStudents" hidden><span>Students</span><div id="ntPick"></div></div>
            <label class="field"><span>Priority</span><select id="ntPriority">${options([{ value: 'normal', label: 'Normal' }, { value: 'urgent', label: 'Urgent (⚠️ prefix, stays on screen)' }], 'normal')}</select></label>
            <label class="field"><span>Also show in the portals for</span><select id="ntKeep">${options([{ value: '1', label: '1 day' }, { value: '3', label: '3 days' }, { value: '7', label: '7 days' }, { value: '0', label: 'Phones only' }], '3')}</select></label>
            <div class="full" style="display:flex;justify-content:flex-end;gap:8px"><button type="submit" class="btn btn-gold">Send now</button></div></form></div></div>
          <div class="card"><div class="card-head"><h2>Automatic notifications</h2><button class="btn btn-sm" id="ntPrefs">Change</button></div><div class="card-body"><dl class="kv">
            ${d.legacy || d.staff ? '<dt></dt><dd class="muted">These switches arrive with the server update; automatic notifications keep working as before.</dd>' : ''}${(d.legacy || d.staff ? [] : [['homework', 'New homework → students and parents'], ['attendance', 'Arrival / absence → parents'], ['marks', 'New marks → students and parents (held exam results wait)'], ['announcements', 'Announcements you publish']])
              .map(([k, t]) => `<dt>${d.prefs[k] === false ? badge('Off', 'muted') : badge('On', 'ok')}</dt><dd>${esc(t)}</dd>`).join('')}</dl></div></div></div>
        <div class="card"><div class="card-head"><h2>Delivery history</h2></div><div class="card-body flush" id="ntHist"></div></div>`;
      const chosen = new Map();
      studentPicker($('#ntPick'), chosen);
      $('#ntBody').addEventListener('input', e => { $('#ntLen').textContent = e.target.value.length; });
      $('#ntTarget').addEventListener('change', e => { $('#ntClasses').hidden = e.target.value !== 'classes'; $('#ntStudents').hidden = e.target.value !== 'students'; });
      $('#ntPrefs').addEventListener('click', () => go('settings', { tab: 'notifications' }));
      $('#ntForm').addEventListener('submit', async e => {
        e.preventDefault();
        const audience = checkedValues(root, 'ntAud');
        const body = { title: $('#ntTitle').value, message: $('#ntBody').value, audience, target: $('#ntTarget').value, class_names: checkedValues(root, 'ntCls'),
          student_ids: [...chosen.keys()], priority: $('#ntPriority').value, keep_days: Number($('#ntKeep').value) };
        const ok = await confirmDialog({ title: 'Send this notification?', confirm: 'Send', text: `To ${esc(audience.map(label).join(', ') || 'nobody')} · ${esc(body.target === 'classes' ? body.class_names.join(', ') : body.target === 'students' ? `${chosen.size} student(s)` : 'whole school')}` });
        if (!ok) return;
        try {
          const r = await api('notify-send', body);
          const pr = r.push_result || {};
          toast(pr.sent !== undefined ? `Sent to ${pr.sent} of ${pr.devices} device(s).` : pr.skipped || 'Posted in the portals.', pr.error ? 'warn' : 'ok', 6000);
          go('notifications');
        } catch (error) { fail(error); }
      });
      $('#ntHist').replaceChildren(table([{ key: 'created_at', label: 'Sent', render: n => fmtDateTime(n.created_at) }, { key: 'title', label: 'Notification', render: n => `<span class="cell-strong">${esc(n.title)}</span><span class="cell-sub">${esc(n.message || '')}</span>` },
        { key: 'audience', label: 'To', render: n => `${esc(label(n.audience))}<span class="cell-sub">${esc(n.target)}</span>` }, { key: 'devices', label: 'Devices', num: true }, { key: 'sent', label: 'Delivered', num: true },
        { key: 'failed', label: 'Failed', num: true, value: n => Math.max(0, (n.devices || 0) - (n.sent || 0)), render: n => num(Math.max(0, (n.devices || 0) - (n.sent || 0))) },
        { key: 'status', label: 'Status', render: n => badge(label(n.status), n.status === 'sent' ? 'ok' : n.status === 'failed' ? 'bad' : 'muted') }, { key: 'sent_by', label: 'By' }],
        d.history, { empty: 'No notifications sent yet.' }));
    },
  };

  // =====================================================================
  // Reports
  // =====================================================================
  const REPORTS = [
    ['Attendance', [['attendance_daily', 'Daily attendance', 'Every student\'s status on one day', 'day'], ['attendance_days', 'Attendance by day', 'Totals per day (weekly / monthly)', 'range'],
      ['attendance_students', 'Attendance by student', 'Present, late, absent, leave and rate', 'range'], ['attendance_classes', 'Attendance by class', 'Class comparison', 'range'],
      ['attendance_months', 'Monthly / annual attendance', 'Per month and class', 'range'], ['attendance_register', 'Full attendance register', 'Every record with tap times', 'range'],
      ['corrections', 'Attendance corrections', 'Who changed what, and why', 'range']]],
    ['Academics', [['class_performance', 'Class performance', 'Averages and pass rates', 'range'], ['student_performance', 'Student performance', 'Average, strongest and weakest subject', 'range'],
      ['exam_results', 'Examination results', 'Marks per exam and student', 'exam']]],
    ['Activity', [['teacher_activity', 'Teacher activity', 'Sign-ins, attendance, homework, marks', 'range'], ['rfid_activity', 'RFID device activity', 'Taps, repeats and unknown cards per reader', 'range'],
      ['parent_activity', 'Parent portal activity', 'Visits and requests per student', 'range'], ['school_activity', 'School activity history', 'The audit trail', 'range']]],
    ['Records', [['students', 'Student list', '', 'none'], ['teachers', 'Teacher list', '', 'none'], ['parents', 'Parent list', '', 'none']]],
  ];
  views.reports = {
    title: 'Reports',
    sub: 'Live school reports as PDF or CSV',
    async render(root, params) {
      const lk = await lookups();
      const LEGACY_REPORTS = PH.staff ? ['attendance_daily', 'attendance_days', 'attendance_students', 'attendance_classes', 'attendance_months', 'attendance_register', 'class_performance', 'student_performance', 'exam_results', 'rfid_activity', 'students']
        : ['attendance_daily', 'attendance_days', 'attendance_classes', 'attendance_months', 'attendance_register', 'school_activity', 'students', 'teachers', 'parents'];
      const groups = REPORTS.map(([g, list]) => [g, list.filter(r => !PH.legacy || LEGACY_REPORTS.includes(r[0]))]).filter(([, list]) => list.length);
      const all = groups.flatMap(([, list]) => list);
      let kind = params.kind || 'attendance_daily';
      root.innerHTML = `<div class="grid g-2-1" style="align-items:start"><div class="card" id="rpOut"><div class="card-body">${emptyState('Choose a report and press Run.')}</div></div>
        <div class="card"><div class="card-head"><h2>Report</h2></div><div class="card-body" style="display:grid;gap:12px">
          <label class="field"><span>Report</span><select id="rpKind">${groups.map(([g, list]) => `<optgroup label="${esc(g)}">${list.map(([k, t]) => `<option value="${k}" ${k === kind ? 'selected' : ''}>${esc(t)}</option>`).join('')}</optgroup>`).join('')}</select><small id="rpDesc"></small></label>
          <label class="field" id="rpPresetF"><span>Period</span><select id="rpPreset">${options([{ value: 'today', label: 'Today' }, { value: 'week', label: 'Last 7 days' }, { value: 'month', label: 'This month' }, { value: '30', label: 'Last 30 days' },
            { value: 'year', label: 'Academic year / last 12 months' }, { value: 'custom', label: 'Custom' }], 'month')}</select></label>
          <div class="form-grid" id="rpDates"><label class="field"><span>From</span><input type="date" id="rpFrom"></label><label class="field"><span>To</span><input type="date" id="rpTo" max="${isoDay()}"></label></div>
          <label class="field" id="rpClassF"><span>Class</span><select id="rpClass">${options(lk.classes, '', { blank: 'All classes' })}</select></label>
          <label class="field" id="rpExamF" hidden><span>Exam</span><select id="rpExam"><option value="">All exams in the period</option></select></label>
          <button class="btn btn-gold" id="rpRun">Run report</button></div></div></div>`;
      const year = lk.years.find(y => y.is_current);
      const preset = () => {
        const p = $('#rpPreset').value, today = isoDay();
        const first = today.slice(0, 8) + '01'; // the 1st of this month in India
        const map = { today: [today, today], week: [isoDay(-6), today], month: [first, today], 30: [isoDay(-29), today], year: [year?.starts_on || isoDay(-364), today] };
        if (map[p]) { $('#rpFrom').value = map[p][0]; $('#rpTo').value = map[p][1]; }
        $('#rpDates').hidden = p !== 'custom' && kindInfo()[3] !== 'day';
      };
      const kindInfo = () => all.find(r => r[0] === $('#rpKind').value);
      const layout = async () => {
        const info = kindInfo();
        $('#rpDesc').textContent = info[2];
        $('#rpPresetF').hidden = info[3] !== 'range';
        $('#rpDates').hidden = info[3] === 'none' || info[3] === 'exam' ? true : info[3] === 'day' ? false : $('#rpPreset').value !== 'custom';
        if (info[3] === 'day') { $('#rpFrom').closest('.field').hidden = true; $('#rpTo').value ||= isoDay(); } else $('#rpFrom').closest('.field').hidden = false;
        $('#rpClassF').hidden = ['teacher_activity', 'rfid_activity', 'school_activity', 'teachers', 'parents', 'exam_results'].includes(info[0]);
        $('#rpExamF').hidden = info[3] !== 'exam';
        if (info[3] === 'exam' && $('#rpExam').options.length === 1) {
          const { exams } = await api('exams-list', {});
          $('#rpExam').insertAdjacentHTML('beforeend', exams.map(e => `<option value="${e.id}">${esc(e.title)} – ${esc(e.subject)} (${fmtDate(e.starts_at)})</option>`).join(''));
        }
      };
      $('#rpKind').addEventListener('change', () => layout().catch(fail));
      $('#rpPreset').addEventListener('change', preset);
      preset();
      await layout();
      $('#rpRun').addEventListener('click', async () => {
        const info = kindInfo();
        const body = { kind: info[0], from: info[3] === 'day' ? $('#rpTo').value : $('#rpFrom').value, to: $('#rpTo').value, class_name: $('#rpClassF').hidden ? '' : $('#rpClass').value, exam_id: info[3] === 'exam' ? $('#rpExam').value : '' };
        if (info[3] === 'exam' && !body.exam_id) { body.from = isoDay(-365); body.to = isoDay(); }
        const out = $('#rpOut');
        out.innerHTML = loading(6);
        try {
          const r = await api('report', body);
          const cols = r.columns.map(k => ({ key: k, label: label(k) }));
          const period = info[3] === 'none' ? 'All records' : info[3] === 'day' ? fmtDay(body.to) : `${fmtDate(r.from)} – ${fmtDate(r.to)}`;
          const subtitle = `${period}${body.class_name ? ' · ' + body.class_name : ''} · ${r.rows.length} row${r.rows.length === 1 ? '' : 's'}`;
          out.innerHTML = `<div class="card-head"><h2>${esc(info[1])}</h2><span class="sub">${esc(subtitle)}</span><button class="btn btn-sm" id="rpCsv">CSV</button><button class="btn btn-sm btn-gold" id="rpPdf">PDF</button></div><div class="card-body flush" id="rpTable"></div>`;
          $('#rpTable').replaceChildren(table(cols.map(c => ({ ...c, num: typeof r.rows[0]?.[c.key] === 'number', render: row => esc(cellText(row[c.key]) || '—') })), r.rows, { empty: 'No records for this choice.' }));
          const fileBase = `${info[0]}-${body.to || isoDay()}`;
          $('#rpCsv').addEventListener('click', () => download(fileBase + '.csv', toCSV(cols, r.rows.map(row => Object.fromEntries(cols.map(c => [c.key, cellText(row[c.key])]))))));
          $('#rpPdf').addEventListener('click', () => printDocument(info[1], subtitle, printTable(cols, r.rows)));
        } catch (error) { out.innerHTML = `<div class="card-body">${emptyState('The report could not be run.', ' ' + error.message)}</div>`; }
      });
    },
  };

  // =====================================================================
  // Settings
  // =====================================================================
  views.settings = {
    title: 'Settings',
    sub: 'School details, portals, attendance, notifications and security',
    async render(root, params) {
      const s = await api('settings-get');
      const tab = PH.staff ? 'attendance' : PH.legacy && params.tab === 'notifications' ? 'school' : params.tab || 'school';
      root.innerHTML = tabsHtml('stTabs', [['school', 'School'], ['portals', 'Portals'], ['attendance', 'Attendance'], ['notifications', 'Notifications'], ['security', 'Security']].filter(([k]) => (PH.staff ? k === 'attendance' : !PH.legacy || k !== 'notifications')), tab) + '<div id="stPane"></div>';
      const sw = (key, text, on) => `<label class="check" style="padding:8px 0"><input type="checkbox" data-k="${key}" ${on !== false ? 'checked' : ''}> ${esc(text)}</label>`;
      const save = async (key, value, msg) => { await api('settings-save', { key, value }); toast(msg || 'Settings saved.'); };
      const panes = {
        school: () => {
          const v = s.school || {};
          $('#stPane').innerHTML = `<div class="card"><div class="card-head"><h2>School information</h2></div><div class="card-body"><form class="form-grid" id="scF">
            ${[['name', 'School name', 120], ['principal_name', 'Principal name', 120], ['motto', 'Motto', 160], ['phone', 'Phone', 40], ['email', 'E-mail', 200], ['website', 'Website (https://)', 200]].filter(([k]) => !PH.legacy || !['principal_name', 'motto'].includes(k))
              .map(([k, t, max]) => `<label class="field"><span>${t}</span><input data-k="${k}" maxlength="${max}" value="${esc(v[k] || '')}"></label>`).join('')}
            <label class="field full"><span>Address</span><input data-k="address" maxlength="300" value="${esc(v.address || '')}"></label>
            <div class="full" style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap"><span class="muted">Academic year: ${esc(s.academic_year?.name || 'not set')} · <button type="button" class="link" id="scYears">Manage academic years, classes and subjects</button></span><button class="btn btn-gold">Save</button></div></form></div></div>`;
          $('#scYears').addEventListener('click', () => go('academics', { tab: 'years' }));
          $('#scF').addEventListener('submit', async e => { e.preventDefault(); try { await save('school', Object.fromEntries($$('[data-k]', e.target).map(i => [i.dataset.k, i.value]))); PH.resetLookups(); $('#schoolName').textContent = $('[data-k=name]', e.target).value || 'Principal Hub'; } catch (error) { fail(error); } });
        },
        portals: () => {
          const v = s.portal || {};
          $('#stPane').innerHTML = `<div class="card"><div class="card-head"><h2>Portal availability</h2></div><div class="card-body" id="poF">
            ${PH.legacy ? '' : sw('student_portal', 'Student portal is open (students can sign in)', v.student_portal) + sw('teacher_portal', 'Teacher portal is open (teachers can sign in)', v.teacher_portal)}
            ${sw('parent_code_access', 'Parent portal is open (parents open it with their child\'s student code)', v.parent_code_access)}
            <h3 style="font-size:14px;margin:14px 0 4px">What parents can see</h3>
            ${sw('parent_show_attendance', 'Attendance', v.parent_show_attendance)}${sw('parent_show_homework', 'Homework and completion', v.parent_show_homework)}
            ${sw('parent_show_timetable', 'Timetable', v.parent_show_timetable)}${sw('parent_show_teacher_notes', 'Teacher notes and requests', v.parent_show_teacher_notes)}
            <p class="note">Closing the student or teacher portal stops new sign-ins at once; you are asked to confirm with your secret code.</p>
            <div style="display:flex;justify-content:flex-end"><button class="btn btn-gold" id="poSave">Save</button></div></div></div>`;
          $('#poSave').addEventListener('click', async () => { try { await save('portal', Object.fromEntries($$('[data-k]', $('#poF')).map(i => [i.dataset.k, i.checked]))); s.portal = Object.fromEntries($$('[data-k]', $('#poF')).map(i => [i.dataset.k, i.checked])); } catch (error) { fail(error); } });
        },
        attendance: () => {
          const v = s.attendance || {};
          $('#stPane').innerHTML = `<div class="card"><div class="card-head"><h2>Attendance</h2></div><div class="card-body"><form class="form-grid" id="atF">
            <label class="field"><span>A tap is late after</span><input type="time" id="atLate" value="${esc(v.late_after || '09:30')}"></label>
            <label class="check" style="align-self:end"><input type="checkbox" id="atBoard" ${v.leaderboard_for_students !== false ? 'checked' : ''}> Show the monthly attendance leaderboard to students</label>
            <p class="note full">RFID readers mark a student present on their first tap of the day. Repeat taps are logged but never create a second record.</p>
            <div class="full" style="display:flex;justify-content:flex-end"><button class="btn btn-gold">Save</button></div></form></div></div>`;
          $('#atF').addEventListener('submit', async e => { e.preventDefault(); try { await save('attendance', { late_after: $('#atLate').value, leaderboard_for_students: $('#atBoard').checked }); } catch (error) { fail(error); } });
        },
        notifications: () => {
          const v = s.notifications || {};
          $('#stPane').innerHTML = `<div class="card"><div class="card-head"><h2>Automatic phone notifications</h2></div><div class="card-body" id="nfF">
            ${sw('homework', 'New homework (students and parents)', v.homework)}${sw('attendance', 'Arrival, absence and leave (parents)', v.attendance)}
            ${sw('marks', 'New marks (students and parents)', v.marks)}${sw('announcements', 'Announcements published from the hub', v.announcements)}
            <p class="note">Each person also chooses on their own device whether to receive notifications.</p>
            <div style="display:flex;justify-content:flex-end"><button class="btn btn-gold" id="nfSave">Save</button></div></div></div>`;
          $('#nfSave').addEventListener('click', async () => { try { const value = Object.fromEntries($$('[data-k]', $('#nfF')).map(i => [i.dataset.k, i.checked])); await save('notifications', value); s.notifications = value; } catch (error) { fail(error); } });
        },
        security: () => {
          const v = s.security || {};
          $('#stPane').innerHTML = `<div class="grid g2"><div class="card"><div class="card-head"><h2>Principal Hub sessions</h2></div><div class="card-body"><form class="form-grid" id="seF">
            ${[['session_idle_minutes', 'Sign out after idle (minutes)', 5, 240], ['session_max_hours', 'Maximum session (hours)', 1, 24], ['lockout_threshold', 'Lock after failed sign-ins', 3, 20],
              ['lockout_minutes', 'Lock for (minutes)', 5, 1440], ['step_up_minutes', 'Secret code confirmation lasts (minutes)', 1, 30]]
              .map(([k, t, min, max]) => `<label class="field"><span>${t}</span><input type="number" data-k="${k}" min="${min}" max="${max}" value="${esc(v[k] ?? '')}"></label>`).join('')}
            <div class="full" style="display:flex;justify-content:flex-end"><button class="btn btn-gold">Save</button></div></form></div></div>
            <div class="card"><div class="card-head"><h2>Your codes</h2></div><div class="card-body" style="display:grid;gap:12px">
              <p>Issue a new Principal login code and secret code. You are signed out and must sign in with the new codes.</p><button class="btn" id="seMine">New login and secret codes</button>
              <p>Change the school code (level 1).</p><div style="display:flex;gap:8px"><input id="seSchool" maxlength="60" placeholder="New school code (8+ characters)" style="text-transform:uppercase"><button class="btn" id="seSchoolBtn">Change</button></div>
              <p>Sign every student or teacher out of the portals (for example after a lost phone).</p><div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn btn-danger" data-revoke="teachers">Sign out all teachers</button><button class="btn btn-danger" data-revoke="students">Sign out all students</button></div>
            </div></div></div>`;
          $('#seF').addEventListener('submit', async e => { e.preventDefault(); try { await save('security', Object.fromEntries($$('[data-k]', e.target).map(i => [i.dataset.k, i.value]))); } catch (error) { fail(error); } });
          $('#seMine').addEventListener('click', async () => {
            const ok = await confirmDialog({ title: 'Issue new Principal codes?', confirm: 'Issue new codes', danger: true, text: 'Your current login and secret codes stop working at once. Write the new ones down before closing the next window.' });
            if (!ok) return;
            try {
              const r = await api('admin-reset-codes', { id: PH.session.info.admin.id });
              const mm = PH.showCredentials('New Principal codes', PH.session.info.admin.display_name, [['Principal login code', r.login_code], ['Principal secret code', r.secret_code]], 'These are shown only now. You will be signed out; sign in with the new codes.');
              void mm;
            } catch (error) { fail(error); }
          });
          $('#seSchoolBtn').addEventListener('click', async () => { try { await api('school-code-change', { school_code: $('#seSchool').value }); $('#seSchool').value = ''; toast('School code changed. Use it next time you sign in.'); } catch (error) { fail(error); } });
          $$('[data-revoke]').forEach(b => b.addEventListener('click', async () => {
            const ok = await confirmDialog({ title: `Sign out all ${b.dataset.revoke}?`, danger: true, confirm: 'Sign them out', text: 'Everyone in this group must sign in again on every device.' });
            if (!ok) return;
            try { const r = await api('session-revoke', { scope: b.dataset.revoke }); toast(`${r.removed} session(s) ended.`); } catch (error) { fail(error); }
          }));
        },
      };
      onTabs('stTabs', t => panes[t]());
      panes[tab]();
    },
  };

  // =====================================================================
  // Audit trail
  // =====================================================================
  views.audit = {
    title: 'Audit trail',
    sub: 'Every change made in the hub: who, when, what. Entries cannot be edited or deleted.',
    async render(root) {
      actionsBar('<button class="btn" id="auCsv">Export CSV</button>');
      const st = { search: '', area: '', from: '', to: '', offset: 0, limit: 100 };
      root.innerHTML = `<div class="card"><div class="card-body"><div class="filters"><label class="field grow"><span>Search</span><input type="search" id="auSearch" placeholder="Summary, action or person"></label>
          <label class="field"><span>Area</span><select id="auArea"><option value="">All areas</option></select></label>
          <label class="field"><span>From</span><input type="date" id="auFrom"></label><label class="field"><span>To</span><input type="date" id="auTo"></label></div></div></div>
        <div class="card"><div class="card-head"><h2>Audit trail</h2><span class="sub" id="auCount"></span></div><div class="card-body flush" id="auTable">${loading()}</div><div class="pager" id="auPager"></div></div>
        <div class="card"><div class="card-head"><h2>Sign-in and security events</h2></div><div class="card-body flush" id="auSec">${loading()}</div></div>`;
      let rows = [];
      const load = async () => {
        const d = await api('audit-log', st);
        rows = d.entries;
        if ($('#auArea').options.length === 1) $('#auArea').insertAdjacentHTML('beforeend', d.areas.map(a => `<option value="${esc(a.area)}">${esc(label(a.area))} (${a.entries})</option>`).join(''));
        $('#auCount').textContent = `${num(d.total)} entr${d.total === 1 ? 'y' : 'ies'}`;
        $('#auTable').replaceChildren(table([{ key: 'created_at', label: 'When', render: e => fmtDateTime(e.created_at) }, { key: 'actor_name', label: 'By' },
          { key: 'action', label: 'Action', render: e => `<span class="mono">${esc(e.action)}</span>` }, { key: 'summary', label: 'What happened' },
          { key: 'target', label: 'Record', sort: false, render: e => esc([e.target_type, e.target_id].filter(Boolean).join(' · ') || '—') }], rows, { empty: 'No entries match.', onRow: e => modal({ title: e.summary || e.action,
            body: `<dl class="kv"><dt>When</dt><dd>${fmtDateTime(e.created_at)}</dd><dt>By</dt><dd>${esc(e.actor_name || 'System')}</dd><dt>Action</dt><dd class="mono">${esc(e.action)}</dd><dt>Record</dt><dd>${esc([e.target_type, e.target_id].filter(Boolean).join(' · ') || '—')}</dd></dl>
              <pre style="white-space:pre-wrap;background:var(--bg-2);padding:12px;border-radius:10px;font:12px var(--mono);overflow:auto">${esc(JSON.stringify(e.details || {}, null, 2))}</pre>` }) }));
        $('#auPager').innerHTML = `<span>${d.total ? `${st.offset + 1}–${st.offset + rows.length} of ${d.total}` : ''}</span><span><button class="btn btn-sm" id="auPrev" ${st.offset ? '' : 'disabled'}>Newer</button> <button class="btn btn-sm" id="auNext" ${st.offset + rows.length < d.total ? '' : 'disabled'}>Older</button></span>`;
        $('#auPrev').addEventListener('click', () => { st.offset = Math.max(0, st.offset - st.limit); load().catch(fail); });
        $('#auNext').addEventListener('click', () => { st.offset += st.limit; load().catch(fail); });
      };
      $('#auSearch').addEventListener('input', debounce(e => { st.search = e.target.value; st.offset = 0; load().catch(fail); }, 300));
      [['#auArea', 'area'], ['#auFrom', 'from'], ['#auTo', 'to']].forEach(([s, k]) => $(s).addEventListener('change', e => { st[k] = e.target.value; st.offset = 0; load().catch(fail); }));
      $('#auCsv').addEventListener('click', () => download(`audit-trail-${isoDay()}.csv`, toCSV(['created_at', 'actor_name', 'action', 'summary', 'target_type', 'target_id'].map(k => ({ key: k, label: label(k) })), rows)));
      await load();
      const sec = await api('security-log', {});
      $('#auSec').replaceChildren(table([{ key: 'created_at', label: 'When', render: e => fmtDateTime(e.created_at) }, { key: 'kind', label: 'Event', render: e => badge(label(e.kind), /fail|lock/.test(e.kind) ? 'bad' : e.kind === 'sign_in' ? 'ok' : 'muted') },
        { key: 'display_name', label: 'Account' }, { key: 'detail', label: 'Detail' }], sec.events.slice(0, 200), { empty: 'No security events.' }));
    },
  };
})();
