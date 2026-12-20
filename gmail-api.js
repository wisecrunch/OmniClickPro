// Gmail API client for the attachment cleaner. Runs in the extension page; the token stays in Chrome's identity cache.
const OmniGmail = (() => {
  const SCOPE = 'https://www.googleapis.com/auth/gmail.modify';
  const BASE = 'https://gmail.googleapis.com/gmail/v1/users/me/';

  const fromB64url = (s) => atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  const toB64url = (str) => btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  function b64urlToBytes(s) {
    const bin = fromB64url(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function token(interactive) {
    const result = await chrome.identity.getAuthToken({ interactive, scopes: [SCOPE], enableGranularPermissions: true });
    const value = typeof result === 'string' ? result : result && result.token;
    if (!value) throw new Error('Google sign-in is required.');
    if (result.grantedScopes && !result.grantedScopes.includes(SCOPE)) throw new Error('Allow OmniClick to manage your Gmail messages to use the attachment cleaner.');
    return value;
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function api(path, { method = 'GET', body, blob, url, headers: extra } = {}) {
    let auth = await token(false);
    let refreshed = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      let res;
      try {
        res = await fetch(url || BASE + path, {
          method, cache: 'no-store', redirect: 'error',
          headers: { Authorization: `Bearer ${auth}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...extra },
          body: blob || (body ? JSON.stringify(body) : undefined),
        });
      } catch {
        await sleep(1000 * (attempt + 1));
        continue;
      }
      if (res.status === 401 && !refreshed) {
        refreshed = true;
        await chrome.identity.removeCachedAuthToken({ token: auth });
        auth = await token(false);
        continue;
      }
      if (res.status === 429 || res.status >= 500) {
        await sleep(Math.min(15000, Number(res.headers.get('Retry-After') || 0) * 1000 || 1500 * (attempt + 1)));
        continue;
      }
      if (!res.ok) {
        const details = await res.json().catch(() => ({}));
        throw new Error(`Gmail (${res.status}): ${(details.error && details.error.message) || res.statusText}`);
      }
      return res.status === 204 ? null : res.json();
    }
    throw new Error('Could not reach Gmail. Check your connection and try again.');
  }

  const headerOf = (msg, name) => {
    const h = ((msg.payload && msg.payload.headers) || []).find((x) => x.name.toLowerCase() === name);
    return h ? h.value : '';
  };

  const extOf = (name) => ((name || '').match(/\.(\w+)$/) || [, ''])[1].toLowerCase();

  function attachmentsOf(msg, minBytes, typeExts) {
    const out = [];
    const walk = (part) => {
      if (part.filename && part.body && part.body.attachmentId && part.body.size >= minBytes && (!typeExts || typeExts.includes(extOf(part.filename)))) {
        out.push({ partId: part.partId || '', name: part.filename, mime: part.mimeType || '', size: part.body.size, attachmentId: part.body.attachmentId });
      }
      (part.parts || []).forEach(walk);
    };
    if (msg.payload) walk(msg.payload);
    return out;
  }

  return {
    connect: () => token(true),
    isConnected: () => token(false).then(() => true, () => false),
    async signOut() {
      const t = await token(false).catch(() => null);
      if (t) {
        await fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(t), { method: 'POST' }).catch(() => {});
        await chrome.identity.removeCachedAuthToken({ token: t });
      }
    },
    profile: () => api('profile'),

    // Finds messages with attachments of at least minBytes. Returns [{ id, threadId, labelIds, from, subject, date, attachments }].
    async search({ minBytes, extra = '', maxMessages = 300, typeExts = null, onProgress = () => {} }) {
      const q = `has:attachment larger:${minBytes} ${extra}`.trim();
      const ids = [];
      let pageToken;
      do {
        const params = new URLSearchParams({ q, maxResults: String(Math.min(100, maxMessages - ids.length)) });
        if (pageToken) params.set('pageToken', pageToken);
        const page = await api('messages?' + params);
        ids.push(...(page.messages || []).map((m) => m.id));
        pageToken = page.nextPageToken;
        onProgress(`Found ${ids.length} emails…`);
      } while (pageToken && ids.length < maxMessages);

      const results = [];
      let next = 0, done = 0;
      const worker = async () => {
        while (next < ids.length) {
          const id = ids[next++];
          const msg = await api(`messages/${id}?format=full`);
          const attachments = attachmentsOf(msg, minBytes, typeExts);
          if (attachments.length) {
            results.push({
              id, threadId: msg.threadId, size: Number(msg.sizeEstimate) || 0, labelIds: msg.labelIds || [], internalDate: Number(msg.internalDate) || 0,
              from: headerOf(msg, 'from'), subject: headerOf(msg, 'subject') || '(no subject)', attachments,
            });
          }
          onProgress(`Reading emails… ${++done}/${ids.length}`);
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
      return results;
    },

    async attachmentBytes(messageId, attachmentId) {
      const data = await api(`messages/${messageId}/attachments/${encodeURIComponent(attachmentId)}`);
      return b64urlToBytes(data.data);
    },

    async raw(messageId) {
      const msg = await api(`messages/${messageId}?format=raw`);
      return fromB64url(msg.raw);
    },

    // Adds the rewritten message in the same thread with the same labels and original date.
    // Uses the multipart upload endpoint so messages larger than a few MB are accepted.
    insert(rawString, { labelIds, threadId }) {
      const bytes = new Uint8Array(rawString.length);
      for (let i = 0; i < rawString.length; i++) bytes[i] = rawString.charCodeAt(i);
      const boundary = 'omniclick' + crypto.randomUUID().replaceAll('-', '');
      const meta = JSON.stringify({ threadId, labelIds: labelIds.filter((l) => l !== 'DRAFT') });
      const blob = new Blob([
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: message/rfc822\r\n\r\n`,
        bytes, `\r\n--${boundary}--`]);
      return api('', {
        method: 'POST', blob, headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        url: 'https://gmail.googleapis.com/upload/gmail/v1/users/me/messages?uploadType=multipart&internalDateSource=dateHeader',
      });
    },
    trash: (messageId) => api(`messages/${messageId}/trash`, { method: 'POST' }),
  };
})();
