// Run with: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load(file, expr, globals = {}) {
  const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  return vm.runInNewContext(`${src}\n;${expr}`, { console, BigInt, btoa, atob, ...globals });
}

function wav(format, blocks, rate = 8000) {
  const align = 65, dataLen = blocks * align;
  const buf = new ArrayBuffer(44 + dataLen), dv = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => dv.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); dv.setUint32(4, 36 + dataLen, true); w(8, 'WAVE'); w(12, 'fmt ');
  dv.setUint32(16, 16, true); dv.setUint16(20, format, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, rate, true); dv.setUint16(32, align, true);
  w(36, 'data'); dv.setUint32(40, dataLen, true);
  return buf;
}

test('gsm: non-GSM input is passed through as null', () => {
  const { toPcmWav } = load('gsm.js', 'GapGsm');
  assert.strictEqual(toPcmWav(new Uint8Array(100).buffer), null);
  assert.strictEqual(toPcmWav(wav(1, 2)), null);
});

test('gsm: WAV49 decodes to PCM WAV of the right size and rate', () => {
  const { toPcmWav } = load('gsm.js', 'GapGsm');
  const out = toPcmWav(wav(49, 3, 8000));
  assert.ok(out);
  const dv = new DataView(out);
  assert.strictEqual(String.fromCharCode(...new Uint8Array(out, 0, 4)), 'RIFF');
  assert.strictEqual(dv.getUint16(20, true), 1);
  assert.strictEqual(dv.getUint32(24, true), 8000);
  assert.strictEqual(dv.getUint32(40, true), 3 * 320 * 2);
  assert.strictEqual(out.byteLength, 44 + 3 * 320 * 2);
});

test('notes: thread ids normalise and notes validate', () => {
  const N = load('notes-store.js', 'OmniNotes', { chrome: { storage: { local: {} } } });
  assert.strictEqual(N.normalizeThread('#thread-f:255'), 'ff');
  assert.strictEqual(N.key('A@B.com', '#FF0012345678'), N.key('a@b.com', 'ff0012345678'));
  const note = { version: 1, account: 'a@b.com', thread: 'ff0012345678', text: 'hi', subject: 's', color: 'yellow', done: false, updatedAt: 1 };
  assert.ok(N.valid(note));
  assert.ok(!N.valid({ ...note, color: 'red' }));
  assert.ok(!N.valid({ ...note, account: 'nope' }));
  assert.ok(!N.valid({ ...note, text: 'x'.repeat(20001) }));
  assert.ok(!N.valid({ ...note, deleted: true }));
  assert.strictEqual(N.fingerprint(note), N.fingerprint({ ...note }));
});

test('tabs: validation and operations', async () => {
  const store = {};
  const chrome = { storage: { local: {
    get: async (k) => ({ [k]: store[k] }),
    set: async (o) => Object.assign(store, o),
  } } };
  const T = load('tabs-store.js', 'OmniGmailTabsStore', { chrome });
  const tab = { id: 'work', name: 'Work', kind: 'label', value: 'Work', color: '#d9eaff', textColor: '#263247' };
  assert.ok(T.valid(tab));
  assert.ok(!T.valid({ ...tab, color: 'blue' }));
  assert.ok(!T.valid({ ...tab, kind: 'other' }));
  assert.ok(!T.valid({ ...tab, value: '   ' }));
  let tabs = await T.update('a@b.com', { type: 'save', tab });
  assert.strictEqual(tabs.length, 4);
  tabs = await T.update('a@b.com', { type: 'move', id: 'work', before: 'inbox' });
  assert.strictEqual(tabs[0].id, 'work');
  tabs = await T.update('a@b.com', { type: 'remove', id: 'work' });
  assert.strictEqual(tabs.length, 3);
  await assert.rejects(T.update('a@b.com', { type: 'bogus' }));
  await assert.rejects(T.update('not-an-email', { type: 'remove', id: 'x' }));
});

test('mime: strips only the chosen attachment and keeps the rest byte-exact', () => {
  const { strip } = load('mime-strip.js', 'OmniMime');
  const b64 = 'QUJD'.repeat(400); // 1200 bytes decoded
  const msg = [
    'From: a@b.com', 'Subject: Hi', 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="MIX"', '',
    '--MIX', 'Content-Type: multipart/alternative; boundary="ALT"', '',
    '--ALT', 'Content-Type: text/plain; charset=UTF-8', '', 'Hello body', '--ALT--',
    '--MIX', 'Content-Type: application/pdf; name="big.pdf"', 'Content-Disposition: attachment; filename="big.pdf"',
    'Content-Transfer-Encoding: base64', '', b64,
    '--MIX', 'Content-Type: image/png; name="keep.png"', 'Content-Disposition: attachment; filename="keep.png"',
    'Content-Transfer-Encoding: base64', '', 'QUJD',
    '--MIX--', '',
  ].join('\r\n');
  const out = strip(msg, [{ path: '1', name: 'big.pdf', size: 1200 }]);
  assert.ok(!out.includes(b64));
  assert.ok(out.includes('Hello body'));
  assert.ok(out.includes('keep.png'));
  assert.ok(out.includes('[Attachment removed with OmniClick: big.pdf]'));
  assert.ok(out.startsWith('From: a@b.com\r\nSubject: Hi'));
  assert.ok(out.endsWith('--MIX--\r\n'));
  assert.throws(() => strip(msg, [{ path: '0', name: 'x', size: 1 }]));
  assert.throws(() => strip(msg, [{ path: '1', name: 'big.pdf', size: 99999 }]));
  assert.throws(() => strip(msg, [{ path: '', name: 'x', size: 1 }]));
});

test('mime: replaces an attachment body in place and keeps its headers', () => {
  const { rewrite } = load('mime-strip.js', 'OmniMime');
  const msg = ['Content-Type: multipart/mixed; boundary="M"', '', '--M', 'Content-Type: text/plain', '', 'hi', '--M',
    'Content-Type: image/jpeg; name="p.jpg"', 'Content-Disposition: attachment; filename="p.jpg"', 'Content-Transfer-Encoding: base64', '',
    'QUJD'.repeat(300), '--M--', ''].join('\r\n');
  const out = rewrite(msg, [{ path: '1', name: 'p.jpg', size: 900, data: new Uint8Array([65, 66, 67]) }]);
  assert.ok(out.includes('Content-Disposition: attachment; filename="p.jpg"'));
  assert.ok(out.includes('\r\n\r\nQUJD\r\n--M--'));
  assert.ok(!out.includes('QUJD'.repeat(10)));
});
