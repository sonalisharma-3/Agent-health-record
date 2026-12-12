// The hosted sign-in and the private unlock: one signed __session cookie, a real-email check, roles, a random
// patient that stays for the session, the admin and its lockout, 404 for admin routes, 401 for data without a
// session, and a log-out that keeps the browser unlocked. Every fixture is made here, without names.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from './support/helpers.mjs';
import { hashPassword } from '../server/lib/accounts.mjs';
import fs from 'node:fs';
// The admin sign-in and the sign-in log are an optional module (server/lib/signin-admin.mjs) that only the deployed sites have.
const ADMIN_LOG = fs.existsSync(new URL('../server/lib/signin-admin.mjs', import.meta.url));

const SECRET = 'test-secret-test-secret-test-secret-0123456789'; const KEY = 'unlock-key-for-this-test-only-0123456789abcdef'; const ADMIN = 'owner@mail.test'; const PASSWORD = 'correct horse battery';
const err = (code) => Object.assign(new Error(code), { code });
const dns = { // made-up domains: one takes mail, one has only an address, one does not exist, one never answers
  resolveMx: async (d) => (d === 'mail.test' ? [{ exchange: 'mx.mail.test', priority: 10 }] : d === 'slow.test' ? new Promise(() => {}) : d === 'address-only.test' ? Promise.reject(err('ENODATA')) : Promise.reject(err('ENOTFOUND'))),
  resolve4: async (d) => (d === 'address-only.test' ? ['192.0.2.1'] : Promise.reject(err('ENOTFOUND'))), resolve6: async () => Promise.reject(err('ENOTFOUND')),
};
async function server({ unlockKey = null } = {}) {
  const s = await startTestServer({ auth: { email: { secret: SECRET, adminEmails: [ADMIN], adminPasswordHash: await hashPassword(PASSWORD), dns, dnsTimeoutMs: 200, unlockKey } } });
  // A browser: it keeps the one cookie the server gives it.
  let nth = 0; const browser = (ip = `198.51.100.${(nth += 1)}`) => { let cookie = ''; const b = async (method, url, body) => { const r = await fetch(s.base + url, { method, redirect: 'manual', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `${ip}, 10.0.0.1`, 'User-Agent': 'TestBrowser/1.0', ...(cookie ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }); const set = r.headers.get('set-cookie'); if (set) { b.lastSetCookie = set; cookie = /Max-Age=0/.test(set) ? '' : set.split(';')[0]; } const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } return { status: r.status, text, json, headers: r.headers }; }; b.cookie = () => cookie; return b; };
  return { s, browser };
}
const patients = async (s, n = 3) => { const out = []; for (let i = 0; i < n; i += 1) out.push(await s.store.save('Patient', { resourceType: 'Patient', gender: 'female', birthDate: '1970-01-01', identifier: [{ system: 'urn:hospital-desktop:mrn', type: { coding: [{ code: 'MR' }] }, value: `N10000${i}` }] }, { branch: 'main', updatedBy: 'test' })); return out; };

test('the private unlock: locked means 404 everywhere; the right link unlocks; tries are limited and logged', async () => {
  const { s, browser } = await server({ unlockKey: KEY });
  try {
    const b = browser();
    for (const url of ['/', '/index.html', '/healthz', '/shared/ui.css', '/auth/mode', '/fhir/R4/Patient', '/dicom-web/studies', '/api/pacs/worklist', '/pathology/slides/x/info', '/admin/', '/admin/api/signins', '/ehr/']) { const r = await b('GET', url); assert.equal(r.status, 404, url); assert.equal(r.text, 'Not found', url); assert.equal(r.headers.get('x-robots-tag'), 'noindex'); }
    assert.equal((await b('POST', '/auth/signin', { email: 'someone@mail.test', role: 'nurse' })).status, 404);
    const wrong = await b('GET', '/unlock/not-the-key'); assert.equal(wrong.status, 404); assert.equal(wrong.text, 'Not found'); assert.equal(b.cookie(), '');
    const right = await b('GET', `/unlock/${KEY}`); assert.equal(right.status, 302); assert.equal(right.headers.get('location'), '/');
    assert.match(b.lastSetCookie, /^__session=/); assert.match(b.lastSetCookie, /HttpOnly/); assert.match(b.lastSetCookie, /Secure/); assert.match(b.lastSetCookie, /SameSite=Lax/); assert.match(b.lastSetCookie, /Max-Age=259(1\d{3}|2000)/, '30 days');
    assert.equal((await b('GET', '/')).status, 200); assert.equal((await b('GET', '/healthz')).status, 200); assert.equal((await b('GET', '/auth/mode')).json.signedIn, false);
    // A cookie that was changed by hand is worth nothing.
    const forged = browser(); const parts = b.cookie().split('='); const res = await fetch(`${s.base}/`, { headers: { Cookie: `${parts[0]}=${parts[1].slice(0, -3)}abc` } }); assert.equal(res.status, 404); await res.text(); assert.equal((await forged('GET', '/')).status, 404);
    // Ten tries an hour from one address: the eleventh is refused even with the right key.
    const other = browser('203.0.113.9'); for (let i = 0; i < 10; i += 1) assert.equal((await other('GET', `/unlock/wrong-${i}`)).status, 404);
    assert.equal((await other('GET', `/unlock/${KEY}`)).status, 404, 'rate limited'); assert.equal(other.cookie(), '');
    const log = await s.store.query('UnlockAttempt', {}); if (!ADMIN_LOG) { assert.equal(log.length, 0, 'nothing is recorded without the admin module'); return; } assert.equal(log.length, 13); assert.equal(log.filter((x) => x.success).length, 1); assert.ok(log.some((x) => x.result === 'rate-limited' && x.ip === '203.0.113.9')); assert.ok(log.every((x) => x.browser === 'TestBrowser/1.0' && x.at));
    assert.ok(!JSON.stringify(log).includes(KEY), 'the key is never written down');
  } finally { await s.close(); }
});

test('emails, roles, the patient who stays, the admin and its lockout, 404 and 401, and logging out', async () => {
  const { s, browser } = await server({ unlockKey: KEY });
  try {
    const made = await patients(s); const b = browser(); await b('GET', `/unlock/${KEY}`);
    // Emails.
    const bad = (r) => { assert.equal(r.status, 422, r.text); assert.equal(r.json.error, 'Please enter a real email address.'); };
    bad(await b('POST', '/auth/signin', { email: 'not-an-email', role: 'nurse' })); bad(await b('POST', '/auth/signin', { email: 'someone@nowhere', role: 'nurse' })); bad(await b('POST', '/auth/signin', { email: 'someone@made-up-domain.test', role: 'nurse' }));
    const slow = await b('POST', '/auth/signin', { email: 'someone@slow.test', role: 'nurse' }); assert.equal(slow.status, 422); assert.equal(slow.json.error, 'Couldn\'t check that email, try again.');
    assert.equal((await b('POST', '/auth/signin', { email: 'someone@address-only.test', role: 'nurse' })).status, 200, 'a domain with only an address record counts');
    assert.equal((await b('POST', '/auth/signin', { email: 'someone@mail.test', role: 'wizard' })).status, 422);
    // Every role; the email is trimmed and lowercased; the id is a hash, never the email.
    for (const role of ['administrator', 'physician', 'nurse', 'coder', 'payer-medical-director']) { const one = browser(); await one('GET', `/unlock/${KEY}`); const r = await one('POST', '/auth/signin', { email: '  Some.One@Mail.Test ', role }); assert.equal(r.status, 200, r.text); assert.equal(r.json.me.role, role); assert.match(r.json.me.id, /^u-[0-9a-f]{20}$/); assert.ok(!JSON.stringify(r.json).includes('mail.test')); assert.equal((await one('GET', '/auth/me')).json.me.role, role); }
    // Patient: a random patient from the live record, the same on every page load, and only their own record.
    const pt = browser('192.0.2.77'); await pt('GET', `/unlock/${KEY}`); const in1 = await pt('POST', '/auth/signin', { email: 'p@mail.test', role: 'patient' }); assert.equal(in1.status, 200, in1.text);
    const mine = in1.json.me; assert.ok(made.some((p) => p.id === mine.patientId)); assert.match(mine.patientNumber, /^N10000\d$/); assert.equal(mine.name, `Patient ${mine.patientNumber}`);
    for (let i = 0; i < 3; i += 1) assert.equal((await pt('GET', '/auth/me')).json.me.patientId, mine.patientId);
    assert.equal((await pt('GET', `/fhir/R4/Patient/${mine.patientId}`)).status, 200); assert.equal((await pt('GET', `/fhir/R4/Patient/${made.find((p) => p.id !== mine.patientId).id}`)).status, 403);
    const nurse = browser(); await nurse('GET', `/unlock/${KEY}`); await nurse('POST', '/auth/signin', { email: 'n@mail.test', role: 'nurse' });
    let a = null; // the admin's browser, with the admin module
    if (!ADMIN_LOG) { // no admin module: no Admin choice, admin sign-in refused, /admin is 404 for everyone, and no sign-in is recorded
      assert.equal((await b('POST', '/auth/check-email', { email: ADMIN })).json.admin, false);
      assert.equal((await b('POST', '/auth/signin', { email: ADMIN, role: 'admin', password: PASSWORD })).status, 422);
      for (const who of [b, nurse, pt]) for (const url of ['/admin/', '/admin/app.js', '/admin/api/signins']) assert.equal((await who('GET', url)).status, 404, url);
      assert.equal((await s.store.query('LoginRecord', {})).length, 0);
    } else {
      // Admin: offered only to the listed email, and checked again on the server.
      assert.equal((await b('POST', '/auth/check-email', { email: 'someone@mail.test' })).json.admin, false); assert.equal((await b('POST', '/auth/check-email', { email: ` ${ADMIN.toUpperCase()} ` })).json.admin, true);
      assert.ok(!JSON.stringify((await b('GET', '/auth/mode')).json).includes(ADMIN), 'the admin list never reaches the browser');
      const forced = await b('POST', '/auth/signin', { email: 'someone@mail.test', role: 'admin', password: PASSWORD }); assert.equal(forced.status, 403); assert.equal(forced.json.error, 'Admin sign-in failed');
      a = browser('192.0.2.50'); await a('GET', `/unlock/${KEY}`);
      const wrong = await a('POST', '/auth/signin', { email: ADMIN, role: 'admin', password: 'nope' }); assert.equal(wrong.status, 401); assert.equal(wrong.json.error, 'Admin sign-in failed');
      const ok = await a('POST', '/auth/signin', { email: ADMIN, role: 'admin', password: PASSWORD }); assert.equal(ok.status, 200, ok.text); assert.equal(ok.json.me.admin, true); { const inside = JSON.parse(Buffer.from(a.cookie().split('=')[1].split('.')[0], 'base64url').toString()); const hours = (inside.s.exp - Date.now()) / 3600e3; assert.ok(hours > 7.9 && hours <= 8, `the admin session lasts eight hours (${hours})`); assert.ok(!JSON.stringify(inside).includes('mail.test'), 'no email in the cookie'); }
      // Admin pages: there for the admin, 404 for everyone else, signed in or not.
      assert.equal((await a('GET', '/admin/')).status, 200); const list = await a('GET', '/admin/api/signins'); assert.equal(list.status, 200);
      const results = list.json.records.map((r) => r.result); for (const want of ['success', 'bad-email', 'admin-refused', 'wrong-admin-password']) assert.ok(results.includes(want), want);
      const row = list.json.records.find((r) => r.role === 'patient' && r.result === 'success'); assert.equal(row.email, 'p@mail.test'); assert.equal(row.patientNumber, mine.patientNumber); assert.equal(row.ip, '192.0.2.77'); assert.equal(row.browser, 'TestBrowser/1.0');
      assert.equal((await a('GET', '/admin/api/signins?result=admin-refused')).json.records.length, 1);
      const csv = await a('GET', '/admin/api/signins.csv'); assert.match(csv.headers.get('content-type'), /text\/csv/); assert.match(csv.headers.get('content-disposition'), /attachment/); assert.match(csv.text.split('\n')[0], /^time,email,role,patient number,ip address,browser,result$/);
      assert.equal((await a('GET', '/admin/api/unlocks')).json.records.filter((r) => r.success).length >= 3, true);
      for (const who of [b, nurse, pt]) for (const url of ['/admin/', '/admin/app.js', '/admin/api/signins', '/admin/api/signins.csv', '/admin/api/unlocks']) { const r = await who('GET', url); assert.equal(r.status, 404, url); assert.ok(!r.text.includes('mail.test')); }
    }
    // Unlocked but not signed in: every data route says 401; the sign-in page and what it is made of still load.
    const fresh = browser(); await fresh('GET', `/unlock/${KEY}`);
    for (const url of ['/fhir/R4/Patient', `/fhir/R4/Patient/${made[0].id}`, '/dicom-web/studies', '/api/pacs/worklist', '/api/ins/auth', '/api/ecg/patients', '/pathology/slides/x/info']) assert.equal((await fresh('GET', url)).status, 401, url);
    assert.equal((await fresh('GET', '/api/wallpapers')).status, 200, 'the wallpaper list is shown on the sign-in screen'); assert.equal((await fresh('POST', '/api/wallpapers', {})).status, 401);
    assert.equal((await fresh('POST', '/fhir/R4/Patient', { resourceType: 'Patient' })).status, 401);
    for (const url of ['/', '/desktop.js', '/shared/ui.css', '/healthz']) assert.equal((await fresh('GET', url)).status, 200, url);
    // What the log keeps of a person is the hashed id, never the email.
    const doc = browser(); await doc('GET', `/unlock/${KEY}`); const me = (await doc('POST', '/auth/signin', { email: 'dr@mail.test', role: 'physician' })).json.me;
    const made2 = await doc('POST', '/fhir/R4/Patient', { resourceType: 'Patient', gender: 'male', birthDate: '1980-01-01' }); assert.equal(made2.status, 201, made2.text);
    const trail = JSON.stringify([await s.store.query('TraceStep', {}), await s.store.query('AuditEvent', {})]); assert.ok(trail.includes(me.id)); assert.ok(!trail.includes('mail.test'));
    if (ADMIN_LOG) {
      // Lockout: five wrong tries, then even the right password waits.
      const l = browser('192.0.2.99'); await l('GET', `/unlock/${KEY}`); for (let i = 0; i < 5; i += 1) assert.equal((await l('POST', '/auth/signin', { email: ADMIN, role: 'admin', password: `wrong-${i}` })).status, 401);
      const shut = await l('POST', '/auth/signin', { email: ADMIN, role: 'admin', password: PASSWORD }); assert.equal(shut.status, 429); assert.match(shut.json.error, /15 minutes/);
      assert.ok((await a('GET', '/admin/api/signins?result=locked-out')).json.records.length >= 1);
    }
    // Logging out ends the sign-in and keeps the browser unlocked.
    assert.equal((await nurse('GET', '/fhir/R4/Patient')).status, 200); assert.equal((await nurse('POST', '/auth/logout', {})).status, 200);
    assert.equal((await nurse('GET', '/fhir/R4/Patient')).status, 401); assert.equal((await nurse('GET', '/')).status, 200, 'still unlocked'); assert.equal((await nurse('GET', '/auth/mode')).json.signedIn, false);
  } finally { await s.close(); }
});

test('with no unlock key the lock is off and the sign-in page is open', async () => {
  const { s, browser } = await server();
  try { const b = browser(); assert.equal((await b('GET', '/')).status, 200); assert.equal((await b('GET', '/healthz')).status, 200); assert.equal((await b('GET', '/unlock/anything')).status, 401); assert.equal((await b('GET', '/fhir/R4/Patient')).status, 401); assert.equal((await b('GET', '/')).headers.get('x-robots-tag'), 'noindex'); }
  finally { await s.close(); }
});

test('the files allowed before sign-in are exactly what the sign-in page loads, and every answer is private and not stored', async () => {
  const fs = await import('node:fs'); const path = await import('node:path'); const { SIGN_IN_PAGE } = await import('../server/index.mjs'); const { REPO_ROOT } = await import('../server/db/index.mjs');
  const seen = new Set(); const walk = (u) => { if (seen.has(u)) return; seen.add(u); const text = fs.readFileSync(path.join(REPO_ROOT, 'web', u), 'utf8'); for (const m of text.matchAll(/(?:^|\n)\s*import\s[^'"]*?from\s*['"]([^'"]+)['"]|(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g)) { const to = m[1] || m[2]; walk(to.startsWith('/') ? to : path.posix.join(path.posix.dirname(u), to)); } };
  walk('/desktop.js'); for (const u of ['/', '/index.html', '/shared/ui.css', '/auth/roles']) seen.add(u);
  assert.deepEqual([...SIGN_IN_PAGE].sort(), [...seen].sort(), 'change SIGN_IN_PAGE in server/index.mjs when the sign-in page loads something new');
  const { s, browser } = await server({ unlockKey: KEY });
  try {
    const b = browser(); await b('GET', `/unlock/${KEY}`);
    for (const u of [...SIGN_IN_PAGE, '/auth/mode', '/fhir/R4/Patient', '/ehr/', '/nothing-here']) { const r = await b('GET', u); assert.equal(r.headers.get('cache-control'), 'private, no-store', u); }
    const locked = browser(); const r = await locked('GET', '/'); assert.equal(r.headers.get('cache-control'), 'private, no-store');
  } finally { await s.close(); }
});

test('SIGNIN_ROLES narrows the roles offered at sign-in to roles of the map in force', async () => {
  const { signInRoles } = await import('../server/lib/signin.mjs'); const { PERSON_ROLES } = await import('../server/lib/accounts.mjs');
  assert.deepEqual(signInRoles({}), PERSON_ROLES, 'unset: every role');
  assert.deepEqual(signInRoles({ SIGNIN_ROLES: ' physician, nurse ,not-a-role' }), ['physician', 'nurse'], 'unknown ids are dropped');
  assert.deepEqual(signInRoles({ SIGNIN_ROLES: 'not-a-role' }), PERSON_ROLES, 'nothing valid: every role');
});
