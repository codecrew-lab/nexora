// Printable report card (marks + attendance) for one student.
// Builds a print-only sheet and opens the browser's print dialog, where it can
// be printed or saved as a PDF ("Save as PDF" / "Microsoft Print to PDF").
// Used by the teacher portal, the student Marks page and the parent report.
//
//   NexoraReportCard.print({
//     student: { student_name, class_name, student_code },
//     marks: [{ exam_name, subject, marks_obtained, marks_total, assessed_on, teacher_note }],
//     attendance: [{ attendance_date, status, is_late }],
//     note: 'optional line under the title'
//   });
(function () {
  const make = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };
  const pct = (got, total) => (Number(total) > 0 ? Math.round(Number(got) / Number(total) * 1000) / 10 : null);
  const fmtDate = value => {
    if (!value) return '—';
    const date = new Date(String(value).length === 10 ? value + 'T00:00:00+05:30' : value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  };
  const num = value => {
    const n = Number(value);
    return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  };

  function table(headers, rows, className) {
    const t = make('table', className);
    const head = make('thead');
    const hr = make('tr');
    headers.forEach(h => hr.append(make('th', h.align === 'right' ? 'num' : '', h.label)));
    head.append(hr);
    const body = make('tbody');
    rows.forEach(cells => {
      const tr = make('tr');
      cells.forEach((cell, index) => tr.append(make('td', headers[index].align === 'right' ? 'num' : '', cell)));
      body.append(tr);
    });
    t.append(head, body);
    return t;
  }

  function build({ student = {}, marks = [], attendance = [], note = '' }) {
    const sheet = make('section', 'rc-sheet');
    sheet.id = 'nexoraReportCard';
    sheet.setAttribute('aria-hidden', 'true');

    const head = make('header', 'rc-head');
    const brand = make('div', 'rc-brand');
    const logo = make('img');
    logo.src = 'pwa-icon.svg'; logo.alt = ''; logo.width = 40; logo.height = 40;
    const names = make('div');
    names.append(make('div', 'rc-school', 'NEXORA'), make('div', 'rc-doc', 'Student report card'));
    brand.append(logo, names);
    const issued = make('div', 'rc-issued');
    issued.append(make('div', '', 'Issued ' + fmtDate(new Date().toISOString())));
    if (note) issued.append(make('div', '', note));
    head.append(brand, issued);

    const info = make('dl', 'rc-info');
    [['Student', student.student_name || '—'], ['Class', student.class_name || '—'], ['Student code', student.student_code || '—']]
      .forEach(([label, value]) => { info.append(make('dt', '', label), make('dd', '', value)); });

    // Attendance
    const total = attendance.length;
    const present = attendance.filter(r => String(r.status).toLowerCase() === 'present').length;
    const absent = attendance.filter(r => String(r.status).toLowerCase() === 'absent').length;
    const late = attendance.filter(r => r.is_late === true).length;
    const attendancePct = total ? Math.round(present / total * 1000) / 10 : null;
    const att = make('div', 'rc-block');
    att.append(make('h2', '', 'Attendance'));
    const attGrid = make('div', 'rc-stats');
    [['Recorded days', total], ['Present', present], ['Absent', absent], ['On leave', total - present - absent], ['Late arrivals', late],
      ['Attendance', attendancePct === null ? '—' : attendancePct + '%']]
      .forEach(([label, value]) => { const s = make('div', 'rc-stat'); s.append(make('span', '', label), make('strong', '', value)); attGrid.append(s); });
    att.append(attGrid);
    if (total) {
      const dates = attendance.map(r => r.attendance_date).filter(Boolean).sort();
      att.append(make('p', 'rc-note', 'Period covered: ' + fmtDate(dates[0]) + ' to ' + fmtDate(dates[dates.length - 1]) + '.'));
    }

    // Subject summary
    const bySubject = new Map();
    marks.forEach(m => {
      const s = bySubject.get(m.subject) || { got: 0, total: 0, count: 0 };
      s.got += Number(m.marks_obtained) || 0; s.total += Number(m.marks_total) || 0; s.count += 1;
      bySubject.set(m.subject, s);
    });
    const allGot = marks.reduce((sum, m) => sum + (Number(m.marks_obtained) || 0), 0);
    const allTotal = marks.reduce((sum, m) => sum + (Number(m.marks_total) || 0), 0);
    const summary = make('div', 'rc-block');
    summary.append(make('h2', '', 'Subject summary'));
    if (bySubject.size) {
      const rows = [...bySubject.entries()].sort((a, b) => a[0].localeCompare(b[0]))
        .map(([subject, s]) => [subject, String(s.count), num(s.got) + ' / ' + num(s.total), pct(s.got, s.total) + '%']);
      rows.push(['Overall', String(marks.length), num(allGot) + ' / ' + num(allTotal), (pct(allGot, allTotal) ?? '—') + '%']);
      const t = table([{ label: 'Subject' }, { label: 'Assessments', align: 'right' }, { label: 'Marks', align: 'right' }, { label: 'Average', align: 'right' }], rows, 'rc-table rc-summary');
      summary.append(t);
    } else {
      summary.append(make('p', 'rc-note', 'No marks have been recorded yet.'));
    }

    // Every result
    const detail = make('div', 'rc-block');
    detail.append(make('h2', '', 'Examination results'));
    if (marks.length) {
      const rows = [...marks].sort((a, b) => String(a.assessed_on).localeCompare(String(b.assessed_on)))
        .map(m => [fmtDate(m.assessed_on), m.exam_name, m.subject, num(m.marks_obtained) + ' / ' + num(m.marks_total), pct(m.marks_obtained, m.marks_total) + '%', m.teacher_note || '']);
      detail.append(table([{ label: 'Date' }, { label: 'Exam' }, { label: 'Subject' }, { label: 'Marks', align: 'right' }, { label: '%', align: 'right' }, { label: 'Teacher note' }], rows, 'rc-table'));
    } else {
      detail.append(make('p', 'rc-note', 'No examination results yet.'));
    }

    const signs = make('div', 'rc-signs');
    ['Class teacher', 'Principal', 'Parent / guardian'].forEach(label => {
      const s = make('div', 'rc-sign');
      s.append(make('span', 'rc-line'), make('span', '', label));
      signs.append(s);
    });

    const foot = make('footer', 'rc-foot', 'Generated from the NEXORA school portal. Marks and attendance as recorded by the school on the date of issue.');
    sheet.append(head, info, att, summary, detail, signs, foot);
    return sheet;
  }

  function print(data) {
    document.getElementById('nexoraReportCard')?.remove();
    const sheet = build(data || {});
    document.body.append(sheet);
    const root = document.documentElement;
    const previousTitle = document.title;
    // The title becomes the suggested PDF file name.
    const who = (data?.student?.student_name || 'Student').replace(/[^\w .-]+/g, '').trim();
    document.title = 'Report card - ' + who;
    root.classList.add('printing-report');
    const cleanup = () => {
      root.classList.remove('printing-report');
      document.title = previousTitle;
      sheet.remove();
      window.removeEventListener('afterprint', cleanup);
    };
    window.addEventListener('afterprint', cleanup);
    // Let the logo load before the print preview is taken.
    const img = sheet.querySelector('img');
    const go = () => { try { window.print(); } catch (_) { cleanup(); } };
    if (img && !img.complete) { img.addEventListener('load', go, { once: true }); img.addEventListener('error', go, { once: true }); }
    else setTimeout(go, 50);
  }

  window.NexoraReportCard = { print, build };
})();
