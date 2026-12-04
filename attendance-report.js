// NEXORA daily attendance report, shared by the teacher portal and the Admin Hub.
//
//   NexoraDayReport.print({ schoolName, date: 'YYYY-MM-DD', className, rows })
//
// rows: [{ student_code, student_name, class_name, status, is_late, source, scanned_at }]
// (status null = not marked). The report is laid out for A4 and opened in the
// browser's print dialog, where "Save as PDF" makes the PDF file. A hidden
// frame is used, so pop-up blockers do not stop it.
(function () {
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const longDate = iso => new Date(iso + 'T00:00:00+05:30').toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const time = value => (value ? new Date(value).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '');
  const rate = (present, marked) => (marked ? Math.round((present / marked) * 1000) / 10 + '%' : '—');

  function count(rows) {
    const c = { total: rows.length, present: 0, late: 0, absent: 0, leave: 0, unmarked: 0 };
    rows.forEach(r => {
      if (r.status === 'Present') { c.present++; if (r.is_late) c.late++; }
      else if (r.status === 'Absent') c.absent++;
      else if (r.status === 'Leave') c.leave++;
      else c.unmarked++;
    });
    c.marked = c.present + c.absent + c.leave;
    return c;
  }

  function html({ schoolName, date, className, rows }) {
    const sorted = [...rows].sort((a, b) => String(a.class_name).localeCompare(String(b.class_name), undefined, { numeric: true })
      || String(a.student_name).localeCompare(String(b.student_name)));
    const classes = [...new Set(sorted.map(r => r.class_name))];
    const all = count(sorted);
    const statusCell = r => {
      if (!r.status) return '<span class="s s-none">Not marked</span>';
      const cls = r.status === 'Present' ? (r.is_late ? 's-late' : 's-ok') : r.status === 'Absent' ? 's-bad' : 's-leave';
      return `<span class="s ${cls}">${esc(r.status)}${r.status === 'Present' && r.is_late ? ' (late)' : ''}</span>`;
    };
    const classTables = classes.map(name => {
      const list = sorted.filter(r => r.class_name === name);
      const c = count(list);
      return `<section class="cls">
        <h2>Class ${esc(name)} <small>${c.present} present · ${c.absent} absent · ${c.leave} leave${c.unmarked ? ` · ${c.unmarked} not marked` : ''} · ${rate(c.present, c.marked)}</small></h2>
        <table><thead><tr><th>#</th><th>Student ID</th><th>Name</th><th>Status</th><th>Arrived</th><th>Recorded by</th></tr></thead><tbody>
        ${list.map((r, i) => `<tr><td>${i + 1}</td><td class="mono">${esc(r.student_code)}</td><td>${esc(r.student_name)}</td><td>${statusCell(r)}</td>
          <td>${r.status === 'Present' && r.scanned_at ? time(r.scanned_at) : ''}</td><td>${r.status ? (r.source === 'rfid' ? 'RFID card' : 'Teacher') : ''}</td></tr>`).join('')}
        </tbody></table></section>`;
    }).join('');
    const summary = classes.length > 1 ? `<table class="summary"><thead><tr><th>Class</th><th>Students</th><th>Present</th><th>Late</th><th>Absent</th><th>Leave</th><th>Not marked</th><th>Rate</th></tr></thead><tbody>
      ${classes.map(name => { const c = count(sorted.filter(r => r.class_name === name)); return `<tr><td>${esc(name)}</td><td>${c.total}</td><td>${c.present}</td><td>${c.late}</td><td>${c.absent}</td><td>${c.leave}</td><td>${c.unmarked}</td><td>${rate(c.present, c.marked)}</td></tr>`; }).join('')}
      </tbody></table>` : '';
    return `<!doctype html><html><head><meta charset="utf-8"><title>Attendance ${esc(date)}${className ? ' ' + esc(className) : ''}</title><style>
      @page { size: A4; margin: 14mm 12mm; }
      * { box-sizing: border-box; }
      body { font: 11px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif; color: #111; margin: 0; }
      header { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 2px solid #111; padding-bottom: 8px; margin-bottom: 12px; }
      header h1 { font-size: 18px; margin: 0; } header p { margin: 2px 0 0; color: #444; }
      .kpis { display: grid; grid-template-columns: repeat(6, 1fr); gap: 6px; margin-bottom: 12px; }
      .kpi { border: 1px solid #ccc; border-radius: 6px; padding: 6px 8px; } .kpi b { display: block; font-size: 16px; } .kpi span { color: #555; font-size: 10px; }
      table { width: 100%; border-collapse: collapse; margin-bottom: 10px; }
      th, td { border: 1px solid #bbb; padding: 3px 6px; text-align: left; } th { background: #f0f0f0; font-weight: 600; }
      tr { break-inside: avoid; } .cls { break-inside: auto; } .cls h2 { font-size: 13px; margin: 14px 0 4px; } .cls h2 small { font-weight: 400; color: #555; font-size: 10px; margin-left: 6px; }
      .mono { font-family: ui-monospace, Consolas, monospace; }
      .s { font-weight: 600; } .s-ok { color: #11783b; } .s-late { color: #9a6200; } .s-bad { color: #b42318; } .s-leave { color: #475467; } .s-none { color: #888; font-weight: 400; }
      .sign { display: flex; gap: 40px; margin-top: 28px; } .sign div { flex: 1; border-top: 1px solid #111; padding-top: 4px; color: #444; }
      footer { margin-top: 10px; color: #666; font-size: 9px; }
      * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    </style></head><body>
      <header><div><h1>${esc(schoolName || 'NEXORA')}</h1><p>Daily attendance report${className ? ' · Class ' + esc(className) : ' · All classes'}</p></div>
        <div style="text-align:right"><strong>${esc(longDate(date))}</strong></div></header>
      <div class="kpis">
        <div class="kpi"><b>${all.total}</b><span>Students</span></div>
        <div class="kpi"><b>${all.present}</b><span>Present</span></div>
        <div class="kpi"><b>${all.late}</b><span>Late</span></div>
        <div class="kpi"><b>${all.absent}</b><span>Absent</span></div>
        <div class="kpi"><b>${all.leave}</b><span>Leave</span></div>
        <div class="kpi"><b>${rate(all.present, all.marked)}</b><span>Attendance${all.unmarked ? ` · ${all.unmarked} not marked` : ''}</span></div>
      </div>
      ${summary}${classTables || '<p>No students.</p>'}
      <div class="sign"><div>Class teacher</div><div>Principal</div></div>
      <footer>Generated ${esc(new Date().toLocaleString())} · NEXORA</footer>
    </body></html>`;
  }

  function print(options) {
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
    document.body.append(frame);
    const doc = frame.contentWindow.document;
    doc.open();
    doc.write(html(options));
    doc.close();
    const go = () => {
      frame.contentWindow.focus();
      frame.contentWindow.print();
      setTimeout(() => frame.remove(), 60000);
    };
    setTimeout(go, 300);
  }

  window.NexoraDayReport = { print, html };
})();
