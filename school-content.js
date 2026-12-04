/* What the school office publishes from the Admin Hub (announcements, notes,
   links and files), shown in the student, teacher and parent portals.

   NEXORASchoolContent.render(container, {
     announcements: [{ id, title, body, pinned, publish_at }],
     resources:     [{ id, title, description, kind, body, url, file_name, size_bytes, folder }],
     download: id => Promise<{ file_name, mime_type, data (base64) }>,
   })
   Returns true when there was anything to show. Everything is written as
   text; links open only when they are https. */
(() => {
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  };
  const when = value => {
    const d = value ? new Date(value) : null;
    return d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  };
  const size = n => (n == null ? '' : n < 1048576 ? Math.max(1, Math.round(n / 1024)) + ' KB' : (n / 1048576).toFixed(1) + ' MB');

  async function save(download, item, button) {
    const label = button.textContent;
    button.disabled = true;
    button.textContent = 'Downloading…';
    try {
      const file = await download(item.id);
      if (!file?.data) throw new Error(file?.error || 'This file is not available.');
      const binary = atob(file.data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const url = URL.createObjectURL(new Blob([bytes], { type: file.mime_type || 'application/octet-stream' }));
      const a = el('a');
      a.href = url;
      a.download = file.file_name || item.file_name || 'file';
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      button.textContent = label;
    } catch (error) {
      button.textContent = 'Could not download';
      setTimeout(() => { button.textContent = label; }, 3000);
    } finally {
      button.disabled = false;
    }
  }

  function render(container, { announcements = [], resources = [], download } = {}) {
    if (!container) return false;
    container.replaceChildren();
    if (!announcements.length && !resources.length) return false;

    if (announcements.length) {
      const list = el('ul', 'school-news');
      list.style.cssText = 'list-style:none;margin:0;padding:0;';
      for (const item of announcements) {
        const row = el('li', 'row');
        row.style.display = 'block';
        const head = el('div', 'row-title', item.title);
        const meta = el('span', 'row-meta', (item.pinned ? 'Pinned · ' : '') + when(item.publish_at));
        const body = el('p', null, item.body);
        body.style.cssText = 'margin:6px 0 0;white-space:pre-line;overflow-wrap:anywhere;';
        row.append(head, meta, body);
        list.append(row);
      }
      container.append(list);
    }

    if (resources.length) {
      const heading = el('h3', null, 'Notes and files');
      heading.style.margin = announcements.length ? '16px 0 4px' : '0 0 4px';
      const list = el('div');
      for (const item of resources) {
        const row = el('div', 'row');
        const main = el('div', 'row-main');
        main.append(el('div', 'row-title', item.title));
        const meta = [item.folder, item.description].filter(Boolean).join(' · ');
        if (meta) main.append(el('span', 'row-meta', meta));
        row.append(main);
        if (item.kind === 'file' && typeof download === 'function') {
          const button = el('button', 'btn btn-sm', 'Download' + (item.size_bytes ? ' · ' + size(item.size_bytes) : ''));
          button.type = 'button';
          button.addEventListener('click', () => save(download, item, button));
          row.append(button);
        } else if (item.kind === 'link' && /^https:\/\//.test(item.url || '')) {
          const link = el('a', 'btn btn-sm', 'Open link');
          link.href = item.url;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          row.append(link);
        } else if (item.kind === 'note' && item.body) {
          const details = el('details');
          details.style.width = '100%';
          details.append(el('summary', null, 'Read note'));
          const text = el('p', null, item.body);
          text.style.cssText = 'margin:6px 0 0;white-space:pre-line;overflow-wrap:anywhere;';
          details.append(text);
          row.append(details);
        }
        list.append(row);
      }
      container.append(heading, list);
    }
    return true;
  }

  window.NEXORASchoolContent = { render };
})();
