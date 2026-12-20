// Removes chosen attachment parts from a raw RFC 822 message held as a binary (latin1) string.
// Everything outside the removed parts is kept byte-for-byte; each removed part becomes a short text note.
const OmniMime = (() => {
  function splitHead(str, start, end) {
    if (str.startsWith('\r\n', start)) return { headEnd: start, bodyStart: start + 2 };
    if (str[start] === '\n') return { headEnd: start, bodyStart: start + 1 };
    const re = /\r?\n\r?\n/g;
    re.lastIndex = start;
    const m = re.exec(str);
    if (!m || m.index >= end) return { headEnd: end, bodyStart: end };
    return { headEnd: m.index, bodyStart: m.index + m[0].length };
  }

  function parseHeaders(text) {
    const out = {};
    for (const line of text.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
      const i = line.indexOf(':');
      if (i > 0) {
        const name = line.slice(0, i).trim().toLowerCase();
        if (!(name in out)) out[name] = line.slice(i + 1).trim();
      }
    }
    return out;
  }

  function param(value, name) {
    const m = new RegExp(`;\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i').exec(value || '');
    return m ? (m[1] ?? m[2]) : null;
  }

  const hasName = (value) => /;\s*(?:file)?name\*?\d*\*?\s*=/i.test(value || '');

  function parse(str, start, end, path) {
    const { headEnd, bodyStart } = splitHead(str, start, end);
    const headers = parseHeaders(str.slice(start, headEnd));
    const ct = headers['content-type'] || 'text/plain';
    const node = { path, start, end, headEnd, bodyStart, headers, type: ct.split(';')[0].trim().toLowerCase(), children: [] };
    const boundary = param(ct, 'boundary');
    if (!node.type.startsWith('multipart/') || !boundary) return node;

    const delim = '--' + boundary;
    const marks = [];
    let pos = bodyStart;
    for (;;) {
      const idx = str.indexOf(delim, pos);
      if (idx < 0 || idx >= end) break;
      const after = idx + delim.length;
      const next = str[after];
      const lineStart = idx === bodyStart || str[idx - 1] === '\n';
      if (!lineStart || !(next === undefined || next === '-' || next === '\r' || next === '\n' || next === ' ' || next === '\t')) {
        pos = after;
        continue;
      }
      const final = str.startsWith('--', after);
      let nl = str.indexOf('\n', after);
      if (nl < 0 || nl >= end) nl = end - 1;
      marks.push({ idx, lineEnd: nl + 1, final });
      pos = nl + 1;
      if (final) break;
    }
    marks.forEach((mark, i) => {
      const nextMark = marks[i + 1];
      if (mark.final || !nextMark) return;
      let childEnd = nextMark.idx;
      if (str[childEnd - 1] === '\n') childEnd -= str[childEnd - 2] === '\r' ? 2 : 1;
      const childPath = path === '' ? String(node.children.length) : `${path}.${node.children.length}`;
      node.children.push(parse(str, mark.lineEnd, childEnd, childPath));
    });
    return node;
  }

  function find(node, path) {
    if (node.path === path) return node;
    for (const child of node.children) {
      const hit = find(child, path);
      if (hit) return hit;
    }
    return null;
  }

  const ascii = (s) => String(s).replace(/[^\x20-\x7e]/g, '?');

  function toBase64Lines(bytes, nl) {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin).replace(/.{1,76}/g, '$&' + nl).replace(new RegExp(`(${nl})$`), '');
  }

  // targets: [{ path, name, size, note }]  (path/size as reported by the Gmail API: partId, body.size)
  // A target with `data` (Uint8Array) keeps its headers and gets that content instead of being removed.
  function rewrite(raw, targets) {
    const root = parse(raw, 0, raw.length, '');
    const nl = raw.includes('\r\n') ? '\r\n' : '\n';
    const edits = [];
    for (const t of targets) {
      const node = t.path === '' ? null : find(root, t.path);
      if (!node || node.children.length || node.type.startsWith('multipart/')) {
        throw new Error(`Could not locate "${t.name}" in the message structure.`);
      }
      const disposition = node.headers['content-disposition'] || '';
      const looksLikeAttachment = /^\s*attachment/i.test(disposition) || hasName(disposition) || hasName(node.headers['content-type']);
      if (!looksLikeAttachment) throw new Error(`"${t.name}" does not look like an attachment in the message.`);
      if (/base64/i.test(node.headers['content-transfer-encoding'] || '') && t.size > 0) {
        const approx = ((node.end - node.bodyStart) * 3) / 4;
        if (approx < t.size * 0.8 || approx > t.size * 1.25) throw new Error(`"${t.name}" has an unexpected size in the message.`);
      }
      if (t.data) {
        if (!/base64/i.test(node.headers['content-transfer-encoding'] || '')) throw new Error(`"${t.name}" is not base64 encoded.`);
        edits.push({ start: node.start, end: node.end, text: raw.slice(node.start, node.bodyStart) + toBase64Lines(t.data, nl) });
        continue;
      }
      const text = ascii(t.note || `Attachment removed with OmniClick: ${t.name}`);
      edits.push({
        start: node.start,
        end: node.end,
        text: `Content-Type: text/plain; charset="UTF-8"${nl}Content-Transfer-Encoding: 7bit${nl}${nl}[${text}]`,
      });
    }
    let out = raw;
    for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
    return out;
  }

  const strip = rewrite;
  return { parse, strip, rewrite };
})();
