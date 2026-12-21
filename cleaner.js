(async () => {
  const FEATURE = 'attachment-cleaner';
  const $ = (id) => document.getElementById(id);
  const fmtSize = (b) => (b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.ceil(b / 1e3) + ' KB');

  const TYPES = {
    images: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'bmp', 'tif', 'tiff'],
    documents: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv', 'rtf', 'odt', 'ods'],
    media: ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'mp4', 'mov', 'avi', 'mkv', 'wmv', 'webm', 'm4v'],
    archives: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2'],
  };
  const SHRINKABLE = { 'image/jpeg': 'image/jpeg', 'image/jpg': 'image/jpeg', 'image/png': 'image/png', 'image/webp': 'image/webp' };
  const EXT_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

  const daysAgo = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return d.toISOString().slice(0, 10); };
  const PRESETS = [
    { label: 'Custom', set: null },
    { label: 'Larger than 5 MB', set: { mb: 5 } },
    { label: 'Larger than 10 MB', set: { mb: 10 } },
    { label: 'Larger than 25 MB', set: { mb: 25 } },
    { label: 'Older than 1 year, over 5 MB', set: { mb: 5, before: () => daysAgo(365) } },
    { label: 'Older than 2 years, over 1 MB', set: { mb: 1, before: () => daysAgo(730) } },
    { label: 'Images over 1 MB', set: { mb: 1, type: 'images' } },
    { label: 'Videos and audio over 10 MB', set: { mb: 10, type: 'media' } },
    { label: 'Archives over 5 MB', set: { mb: 5, type: 'archives' } },
    { label: 'Sent mail over 5 MB', set: { mb: 5, where: 'in:sent' } },
  ];

  function el(tag, props = {}, ...kids) {
    const n = Object.assign(document.createElement(tag), props);
    n.append(...kids);
    return n;
  }

  // ---- Remembered save folder (a directory handle can only live in IndexedDB) ----
  const kv = {
    open: () => new Promise((resolve, reject) => {
      const req = indexedDB.open('omniclick-cleaner', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }),
    async run(mode, fn) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction('kv', mode);
        const request = fn(tx.objectStore('kv'));
        tx.oncomplete = () => { db.close(); resolve(request.result); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      });
    },
    get: (k) => kv.run('readonly', (s) => s.get(k)),
    put: (k, v) => kv.run('readwrite', (s) => s.put(v, k)),
  };

  async function folderHandle(interactive) {
    const handle = await kv.get('dir').catch(() => null);
    if (!handle) return null;
    let state = await handle.queryPermission({ mode: 'readwrite' });
    if (state !== 'granted' && interactive) state = await handle.requestPermission({ mode: 'readwrite' });
    return state === 'granted' ? handle : null;
  }

  const sanitize = (s) => s.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim();
  const senderName = (from) => sanitize(from.replace(/<.*>/, '').replace(/"/g, '').trim() || from).slice(0, 40) || 'unknown';
  const dateStem = (msg) => new Date(msg.internalDate).toISOString().slice(0, 10);

  async function uniqueName(dir, name) {
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    for (let n = 0; ; n++) {
      const candidate = n ? `${stem} (${n + 1})${ext}` : name;
      try {
        await dir.getFileHandle(candidate);
      } catch (e) {
        if (e.name === 'NotFoundError') return candidate;
        throw e;
      }
    }
  }

  async function writeToFolder(dir, wantedName, bytes) {
    const name = await uniqueName(dir, wantedName.slice(0, 180));
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    await writable.write(bytes);
    await writable.close();
    if ((await handle.getFile()).size !== bytes.length) throw new Error('Saved file size does not match.');
    return name;
  }

  const rawToBytes = (raw) => {
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  };

  async function downsizeImage(bytes, mime, maxDim, quality) {
    const type = SHRINKABLE[mime];
    const bitmap = await createImageBitmap(new Blob([bytes], { type: mime }));
    const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (type === 'image/jpeg') { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h); }
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    const blob = await canvas.convertToBlob({ type, quality });
    return new Uint8Array(await blob.arrayBuffer());
  }

  const imageMime = (att) => {
    const ext = ((att.name.match(/\.(\w+)$/) || [])[1] || '').toLowerCase();
    return SHRINKABLE[att.mime] ? att.mime : (att.mime === 'application/octet-stream' || !att.mime) ? EXT_MIME[ext] : null;
  };

  // ---- UI state ----
  const state = await OmniClickSettings.load();
  if (!state[FEATURE]) $('disabled').hidden = false;
  let rows = []; // { msg, tr, box, statusCell, done }
  const logEl = $('log');
  const log = (text) => {
    logEl.hidden = false;
    logEl.textContent += text + '\n';
    logEl.scrollTop = logEl.scrollHeight;
  };
  const setStatus = (text, error = false) => {
    $('status').textContent = text;
    $('status').className = error ? 'error' : '';
  };

  for (const [i, p] of PRESETS.entries()) $('preset').append(el('option', { value: String(i), textContent: p.label }));
  $('preset').addEventListener('change', () => {
    const p = PRESETS[Number($('preset').value)].set;
    if (!p) return;
    $('minMb').value = p.mb ?? 5;
    $('before').value = p.before ? p.before() : '';
    $('after').value = '';
    $('type').value = p.type || '';
    $('where').value = p.where || '';
  });
  $('preset').value = '1';

  async function refreshAccount() {
    if (!state[FEATURE]) return;
    if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(chrome.runtime.getManifest().oauth2?.client_id || '')) {
      $('setup').hidden = false;
      $('signIn').hidden = true;
      return;
    }
    const connected = await OmniGmail.isConnected();
    $('signIn').hidden = connected;
    $('signOut').hidden = !connected;
    $('tools').hidden = !connected;
    if (connected) {
      try { me = (await OmniGmail.profile()).emailAddress; $('who').textContent = 'Signed in as ' + me; }
      catch (e) { $('who').textContent = 'Signed in'; setStatus(e.message, true); }
    } else {
      $('who').textContent = 'Not signed in';
    }
  }

  async function refreshFolder() {
    const handle = await kv.get('dir').catch(() => null);
    $('folderName').textContent = handle ? handle.name : 'none chosen';
  }

  const selected = () => rows.filter((r) => r.box.checked && !r.done);
  const attBytes = (msg) => msg.attachments.reduce((n, a) => n + a.size, 0);
  function updateSummary() {
    const sel = selected();
    const live = rows.filter((r) => !r.done);
    for (const id of ['selPage', 'selPageBar']) {
      $(id).checked = live.length > 0 && sel.length === live.length;
      $(id).indeterminate = sel.length > 0 && sel.length < live.length;
    }
    $('summary').textContent = `${sel.length} of ${rows.length} emails selected (${fmtSize(sel.reduce((n, r) => n + attBytes(r.msg), 0))} of attachments)`;
    $('runBtn').disabled = !sel.length;
  }

  function sortRows() {
    const by = {
      size: (a, b) => attBytes(b.msg) - attBytes(a.msg),
      new: (a, b) => b.msg.internalDate - a.msg.internalDate,
      old: (a, b) => a.msg.internalDate - b.msg.internalDate,
      from: (a, b) => a.msg.from.localeCompare(b.msg.from),
    }[$('sort').value];
    rows.sort(by);
    $('rows').replaceChildren(...rows.map((r) => r.tr));
  }

  let me = '';
  let baseMessages = []; // emails on the current page
  let pagesCache = [];   // emails of every page loaded so far (for the duplicate finder)
  let pageTokens = [undefined];
  let pageIndex = 0;
  let lastQuery = null;
  const allLoaded = () => [...new Map(pagesCache.flat().map((m) => [m.id, m])).values()];
  let dupMode = false;
  const gmailUrl = (hash) => `https://mail.google.com/mail/?authuser=${encodeURIComponent(me)}#${hash}`;

  const PREVIEW = {
    jpg: ['image', 'image/jpeg'], jpeg: ['image', 'image/jpeg'], png: ['image', 'image/png'], gif: ['image', 'image/gif'],
    webp: ['image', 'image/webp'], bmp: ['image', 'image/bmp'], pdf: ['pdf', 'application/pdf'],
    mp3: ['audio', 'audio/mpeg'], wav: ['audio', 'audio/wav'], m4a: ['audio', 'audio/mp4'], ogg: ['audio', 'audio/ogg'],
    mp4: ['video', 'video/mp4'], webm: ['video', 'video/webm'], mov: ['video', 'video/mp4'],
    txt: ['text'], csv: ['text'], log: ['text'], json: ['text'], md: ['text'],
  };

  // Opens the attachment in its own popup window. The window is opened straight from the click
  // (so the browser allows it) and pointed at the file once it has downloaded.
  async function previewAttachment(msg, att) {
    const ext = ((att.name.match(/\.(\w+)$/) || [])[1] || '').toLowerCase();
    const [kind, mime] = PREVIEW[ext] || [];
    if (!kind) { setStatus(`No preview for .${ext || 'this'} files. Use “Download attachments” to save it.`, true); return; }
    if (att.size > 100e6) { setStatus('Too large to preview (over 100 MB).', true); return; }
    const width = Math.min(1000, screen.availWidth - 80), height = Math.min(800, screen.availHeight - 80);
    const win = window.open('', '_blank', `popup=yes,width=${width},height=${height},left=${Math.round((screen.availWidth - width) / 2)},top=${Math.round((screen.availHeight - height) / 2)}`);
    if (!win) { setStatus('The popup window was blocked. Allow popups for this page and try again.', true); return; }
    win.document.title = att.name;
    win.document.body.textContent = 'Loading ' + att.name + '…';
    try {
      const bytes = await OmniGmail.attachmentBytes(msg.id, att.attachmentId);
      const url = URL.createObjectURL(new Blob([bytes], { type: kind === 'text' ? 'text/plain;charset=utf-8' : mime }));
      win.location.href = url;
      const timer = setInterval(() => { if (win.closed) { clearInterval(timer); URL.revokeObjectURL(url); } }, 5000);
    } catch (err) {
      win.close();
      setStatus(`Could not preview ${att.name}: ${err.message}`, true);
    }
  }

  function attachmentLine(msg, att) {
    const name = el('a', { href: '#', textContent: `${att.name} (${fmtSize(att.size)})`, title: 'Click to preview in a new window' });
    name.addEventListener('click', (e) => { e.preventDefault(); previewAttachment(msg, att); });
    const search = el('a', {
      href: gmailUrl('search/' + encodeURIComponent(`filename:"${att.name}" has:attachment`)), target: '_blank', rel: 'noopener',
      className: 'gs', textContent: 'Gmail search ↗', title: 'Find this attachment in a Gmail search',
    });
    return el('div', { className: 'att' }, name, search);
  }

  function render(messages, notes = new Map(), preselect = false) {
    rows = messages.map((msg) => {
      const box = el('input', { type: 'checkbox', checked: preselect });
      box.addEventListener('change', updateSummary);
      const statusCell = el('td', { className: 'status' });
      const subject = el('a', { href: gmailUrl('all/' + msg.threadId), target: '_blank', rel: 'noopener', className: 'subj', textContent: msg.subject, title: 'Open this email in Gmail' });
      const note = notes.has(msg.id) ? [el('span', { className: 'dupnote', textContent: notes.get(msg.id) })] : [];
      const tr = el('tr', {},
        el('td', {}, box),
        el('td', { className: 'clip', textContent: msg.from, title: msg.from }),
        el('td', { className: 'subject' }, subject, ...note, ...msg.attachments.map((a) => attachmentLine(msg, a))),
        el('td', { className: 'nowrap', textContent: new Date(msg.internalDate).toLocaleDateString() }),
        el('td', { className: 'nowrap', textContent: fmtSize(msg.size) }),
        statusCell);
      return { msg, tr, box, statusCell, done: false };
    });
    sortRows();
    const any = rows.length > 0;
    $('results').hidden = $('resultsBar').hidden = $('actions').hidden = !any;
    $('dupBar').hidden = !allLoaded().length;
    $('allResults').hidden = !dupMode;
    opt.delMail.checked = opt.delMail.checked && !dupMode;
    opt.delMail.disabled = dupMode;
    updateSummary();
  }

  // ---- Duplicate finder: same name + size across the search results (optionally confirmed by content hash) ----
  async function findDuplicates() {
    const keepNew = $('dupKeep').value === 'new';
    const verify = $('dupVerify').checked;
    const groups = new Map();
    for (const msg of allLoaded()) {
      for (const att of msg.attachments) {
        const key = `${att.name.toLowerCase()}|${att.size}`;
        groups.set(key, [...(groups.get(key) || []), { msg, att }]);
      }
    }
    let candidates = [...groups.values()].filter((g) => g.length > 1);
    if (verify) {
      const confirmed = [];
      let n = 0;
      for (const g of candidates) {
        const byHash = new Map();
        for (const member of g) {
          setStatus(`Verifying content… ${++n}/${candidates.reduce((t, x) => t + x.length, 0)}`);
          const bytes = await OmniGmail.attachmentBytes(member.msg.id, member.att.attachmentId);
          const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((x) => x.toString(16).padStart(2, '0')).join('');
          byHash.set(hash, [...(byHash.get(hash) || []), member]);
        }
        confirmed.push(...[...byHash.values()].filter((x) => x.length > 1));
      }
      candidates = confirmed;
    }

    const derived = new Map(); // message id -> { msg, attachments }
    const notes = new Map();
    let copies = 0, bytes = 0;
    for (const g of candidates) {
      g.sort((a, b) => (keepNew ? b.msg.internalDate - a.msg.internalDate : a.msg.internalDate - b.msg.internalDate));
      const keeper = g[0];
      for (const dup of g.slice(1)) {
        const entry = derived.get(dup.msg.id) || { msg: dup.msg, attachments: [] };
        entry.attachments.push(dup.att);
        derived.set(dup.msg.id, entry);
        notes.set(dup.msg.id, `Duplicate of a copy kept in “${keeper.msg.subject}” (${new Date(keeper.msg.internalDate).toLocaleDateString()})`);
        copies++;
        bytes += dup.att.size;
      }
    }
    if (!copies) { setStatus(`No duplicate attachments found in the ${pagesCache.length} page${pagesCache.length === 1 ? '' : 's'} loaded so far. Load more pages to widen the search.`); return; }
    dupMode = true;
    render([...derived.values()].map((d) => ({ ...d.msg, attachments: d.attachments })), notes, true);
    setStatus(`${copies} duplicate cop${copies === 1 ? 'y' : 'ies'} (${fmtSize(bytes)}) in ${derived.size} emails, all selected. The ${keepNew ? 'newest' : 'oldest'} copy of each file is kept. Tick “Remove attachments” to clean them up.`);
  }

  $('findDups').addEventListener('click', async () => {
    setBusy(true);
    try { await findDuplicates(); } catch (err) { setStatus(err.message, true); }
    setBusy(false);
  });
  $('allResults').addEventListener('click', () => { dupMode = false; render(baseMessages); setStatus('Showing all results.'); });

  // ---- Account, folder, search ----
  $('signIn').addEventListener('click', async () => {
    try { await OmniGmail.connect(); await refreshAccount(); }
    catch (e) { setStatus(e.message, true); }
  });
  $('signOut').addEventListener('click', async () => {
    await OmniGmail.signOut();
    baseMessages = [];
    pagesCache = [];
    dupMode = false;
    $('pager').hidden = true;
    render([]);
    await refreshAccount();
  });

  $('pickFolder').addEventListener('click', async () => {
    try {
      await kv.put('dir', await showDirectoryPicker({ id: 'omniclick-attachments', mode: 'readwrite' }));
      await refreshFolder();
    } catch (e) {
      if (e.name !== 'AbortError') setStatus('Could not choose folder: ' + e.message, true);
    }
  });

  const slashDate = (iso) => iso.replaceAll('-', '/');
  async function loadPage(index) {
    $('searchBtn').disabled = $('prevPage').disabled = $('nextPage').disabled = true;
    setStatus('Searching…');
    try {
      const res = await OmniGmail.searchPage({ ...lastQuery, pageSize: Number($('pageSize').value), pageToken: pageTokens[index], onProgress: setStatus });
      pageIndex = index;
      pageTokens[index + 1] = res.nextPageToken || null;
      pagesCache[index] = res.results;
      baseMessages = res.results;
      dupMode = false;
      render(res.results);
      const count = res.results.reduce((n, m) => n + m.attachments.length, 0);
      setStatus(count ? `${count} attachments (${fmtSize(res.results.reduce((n, m) => n + attBytes(m), 0))}) in ${res.results.length} emails on this page.`
        : res.nextPageToken ? 'No matching attachments on this page. Try the next page.' : 'No emails matched.');
    } catch (err) {
      setStatus(err.message, true);
    }
    $('searchBtn').disabled = false;
    $('pager').hidden = false;
    $('pageInfo').textContent = `Page ${pageIndex + 1}`;
    $('prevPage').disabled = pageIndex === 0;
    $('nextPage').disabled = !pageTokens[pageIndex + 1];
  }

  $('prevPage').addEventListener('click', () => loadPage(pageIndex - 1));
  $('nextPage').addEventListener('click', () => loadPage(pageIndex + 1));

  $('searchForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const mb = Number($('minMb').value);
    if (!(mb > 0)) { setStatus('Enter a size above 0 MB.', true); return; }
    const type = $('type').value;
    const parts = [];
    if ($('after').value) parts.push('after:' + slashDate($('after').value));
    if ($('before').value) parts.push('before:' + slashDate($('before').value));
    if ($('where').value) parts.push($('where').value);
    if (type) parts.push('(' + TYPES[type].map((x) => 'filename:' + x).join(' OR ') + ')');
    if ($('extra').value.trim()) parts.push($('extra').value.trim());
    lastQuery = { minBytes: Math.round(mb * 1048576), extra: parts.join(' '), typeExts: type ? TYPES[type] : null };
    pageTokens = [undefined];
    pagesCache = [];
    await loadPage(0);
  });

  for (const id of ['selPage', 'selPageBar']) {
    $(id).addEventListener('change', () => {
      const on = $(id).checked;
      rows.forEach((r) => { if (!r.done) r.box.checked = on; });
      updateSummary();
    });
  }
  $('sort').addEventListener('change', sortRows);

  // ---- Action option rules: remove / downsize / delete exclude each other ----
  const opt = { dlAtt: $('optDlAtt'), remove: $('optRemove'), downsize: $('optDownsize'), delMail: $('optDelMail'), dlMail: $('optDlMail') };
  const uncheck = (...names) => names.forEach((n) => { opt[n].checked = false; });
  opt.remove.addEventListener('change', () => { if (opt.remove.checked) uncheck('downsize', 'delMail'); });
  opt.downsize.addEventListener('change', () => { if (opt.downsize.checked) uncheck('remove', 'delMail'); $('downsizeOpts').hidden = !opt.downsize.checked; });
  opt.delMail.addEventListener('change', () => {
    if (opt.delMail.checked) { uncheck('remove', 'downsize'); $('downsizeOpts').hidden = true; }
  });

  // ---- Run ----
  function setBusy(busy) {
    ['runBtn', 'searchBtn', 'pickFolder', 'signOut', 'prevPage', 'nextPage'].forEach((id) => { $(id).disabled = busy; });
    Object.values(opt).forEach((o) => { o.disabled = busy; });
    ['findDups', 'allResults'].forEach((id) => { $(id).disabled = busy; });
    if (!busy) {
      opt.delMail.disabled = dupMode;
      $('prevPage').disabled = pageIndex === 0;
      $('nextPage').disabled = !pageTokens[pageIndex + 1];
      updateSummary();
    }
  }

  async function processMessage(row, o, dir, cfg) {
    const { msg } = row;
    if (msg.labelIds.includes('DRAFT')) throw new Error('drafts are skipped');
    const stem = `${dateStem(msg)} ${senderName(msg.from)}`;
    const needRaw = o.dlMail || o.remove || o.downsize;
    const raw = needRaw ? await OmniGmail.raw(msg.id) : null;
    let freed = 0;

    if (o.dlMail) await writeToFolder(dir, sanitize(`${stem} - ${msg.subject}`).slice(0, 150) + '.eml', rawToBytes(raw));

    const bytes = new Map();
    if (o.dlAtt || o.downsize) for (const att of msg.attachments) bytes.set(att, await OmniGmail.attachmentBytes(msg.id, att.attachmentId));
    if (o.dlAtt) for (const att of msg.attachments) await writeToFolder(dir, sanitize(`${stem} - ${att.name}`), bytes.get(att));

    if (o.delMail) {
      await OmniGmail.trash(msg.id);
      return { freed: msg.size, note: 'moved to Trash' };
    }
    if (!o.remove && !o.downsize) return { freed: 0, note: 'downloaded' };

    const targets = [];
    if (o.remove) {
      for (const a of msg.attachments) {
        targets.push({ path: a.partId, name: a.name, size: a.size, note: `Attachment removed with OmniClick: ${a.name} (${fmtSize(a.size)})` });
        freed += a.size;
      }
    } else {
      for (const a of msg.attachments) {
        const mime = imageMime(a);
        if (!mime) continue;
        const original = bytes.get(a);
        let smaller;
        try { smaller = await downsizeImage(original, mime, cfg.maxDim, cfg.quality); } catch { continue; }
        if (smaller.length <= original.length * 0.9) {
          targets.push({ path: a.partId, name: a.name, size: a.size, data: smaller });
          freed += original.length - smaller.length;
        }
      }
    }
    if (!targets.length) return { freed: 0, note: 'nothing to shrink' };

    const rebuilt = OmniMime.rewrite(raw, targets);
    await OmniGmail.insert(rebuilt, { labelIds: msg.labelIds, threadId: msg.threadId });
    try {
      await OmniGmail.trash(msg.id);
    } catch (err) {
      log(`The rebuilt email was added, but the original could not be moved to Trash (“${msg.subject}”): ${err.message}. Delete the original by hand.`);
    }
    return { freed, note: o.remove ? 'attachments removed' : 'images downsized' };
  }

  $('runBtn').addEventListener('click', async () => {
    const o = Object.fromEntries(Object.entries(opt).map(([k, v]) => [k, v.checked]));
    const sel = selected();
    if (!Object.values(o).some(Boolean)) { setStatus('Tick at least one action.', true); return; }
    const needsFolder = o.dlAtt || o.dlMail;
    const dir = needsFolder ? await folderHandle(true) : null;
    if (needsFolder && !dir) { setStatus('Choose a save folder first (needed for downloads).', true); return; }

    const todo = [];
    if (o.dlMail) todo.push('download each email as .eml');
    if (o.dlAtt) todo.push('download attachments');
    if (o.remove) todo.push('remove attachments from the emails');
    if (o.downsize) todo.push('shrink images');
    if (o.delMail) todo.push('move the emails to the Trash');
    const warnings = [];
    if ((o.remove || o.delMail) && !o.dlAtt && !o.dlMail) warnings.push('Nothing is downloaded first. The originals stay only in the Trash for 30 days.');
    if (!confirm(`${sel.length} emails (${fmtSize(sel.reduce((n, r) => n + attBytes(r.msg), 0))} of attachments):\n• ${todo.join('\n• ')}\n\n${warnings.join('\n')}${warnings.length ? '\n\n' : ''}Changed or deleted emails go to the Trash and can be recovered for 30 days. Continue?`)) return;

    const cfg = { maxDim: Number($('maxDim').value) || 1600, quality: (Number($('quality').value) || 75) / 100 };
    setBusy(true);
    let ok = 0, failed = 0, freed = 0;
    for (const row of sel) {
      setStatus(`Working… ${ok + failed + 1}/${sel.length}`);
      row.statusCell.textContent = 'Working…';
      try {
        const res = await processMessage(row, o, dir, cfg);
        freed += res.freed;
        row.done = true;
        row.box.checked = false;
        row.tr.classList.add('done');
        row.statusCell.textContent = res.note;
        log(`${row.msg.subject}: ${res.note}`);
        ok++;
      } catch (err) {
        failed++;
        row.tr.classList.add('failed');
        row.statusCell.textContent = 'Failed';
        log(`FAILED “${row.msg.subject}”: ${err.message}. The email was left as it was.`);
      }
    }
    setStatus(`Done: ${ok} email${ok === 1 ? '' : 's'}, about ${fmtSize(freed)} freed once the Trash is emptied${failed ? `, ${failed} failed (see log)` : ''}.`, !!failed);
    setBusy(false);
  });

  await refreshFolder();
  await refreshAccount();
})();
