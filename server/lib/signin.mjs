// The hosted sign-in. Anyone with a real email address comes in with a role they choose; Admin is for the emails in
// ADMIN_EMAILS with the admin password. Everything the browser holds is in ONE signed cookie named __session (the
// only cookie Firebase Hosting passes through): whether this browser is unlocked, and who is signed in. Each
// sign-in attempt is recorded. Emails and IP addresses are kept only in those records and shown only to an admin:
// everywhere else a person is a hashed id.
import { randomBytes, randomUUID, createHmac, createHash, timingSafeEqual } from 'node:crypto';
import dnsPromises from 'node:dns/promises';
import { HttpError } from './http.mjs';
import { PERSON_ROLES, verifyPassword } from './accounts.mjs';
import { mrnOf } from './clinical-rules.mjs';
import { ROLES } from './roles.mjs';

const COOKIE = '__session'; const SESSION_MS = 12 * 3600e3; const ADMIN_MS = 8 * 3600e3; const DAY = 24 * 3600e3; const UNLOCK_MS = 30 * DAY; const UNLOCK_TRIES = 10; const HOUR = 3600e3;
const LOCK_AFTER = 5; const LOCK_MS = 15 * 60e3; const DNS_MS = 3000;
export const ROLE_LABELS = { ...Object.fromEntries(ROLES.map((r) => [r.id, r.label])), administrator: 'Administrator', physician: 'Physician', nurse: 'Nurse', coder: 'Coder', patient: 'Patient', 'payer-medical-director': 'Insurance Payer' };
export const RESULTS = { success: 'Success', 'bad-email': 'Bad email', 'admin-refused': 'Admin refused', 'wrong-admin-password': 'Wrong admin password', 'locked-out': 'Locked out', 'signed-out': 'Signed out' };
const FORMAT = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
export const cleanEmail = (v) => String(v ?? '').trim().toLowerCase();
export const validFormat = (email) => email.length <= 254 && FORMAT.test(email) && !email.includes('..');
class DnsTimeout extends Error {}

/** Does the domain exist and take mail? An MX lookup, falling back to an address record. No mail server is contacted. */
export function createDomainCheck({ dns = dnsPromises, timeoutMs = DNS_MS, now = () => Date.now() } = {}) {
  const cache = new Map(); // domain -> { ok, at }
  const within = (p) => { let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new DnsTimeout('timeout')), timeoutMs); t.unref?.(); })]).finally(() => clearTimeout(t)); };
  const none = (err) => ['ENOTFOUND', 'ENODATA', 'ESERVFAIL', 'NXDOMAIN', 'ENONAME', 'EBADNAME', 'EREFUSED'].includes(err?.code);
  return async function domainOk(domain) {
    const hit = cache.get(domain); if (hit && now() - hit.at < DAY) return hit.ok;
    const look = async (fn) => { try { const r = await within(fn()); return Array.isArray(r) && r.length > 0; } catch (err) { if (err instanceof DnsTimeout || ['ETIMEOUT', 'ECONNREFUSED', 'EAI_AGAIN'].includes(err?.code)) throw new DnsTimeout('timeout'); if (none(err)) return false; throw new DnsTimeout('timeout'); } };
    let ok = false;
    try { const mx = await within(dns.resolveMx(domain)); ok = Array.isArray(mx) && mx.some((m) => m.exchange && m.exchange !== '.'); if (!ok && Array.isArray(mx) && mx.length) { cache.set(domain, { ok: false, at: now() }); return false; } } // an MX of "." says: no mail here
    catch (err) { if (err instanceof DnsTimeout || ['ETIMEOUT', 'ECONNREFUSED', 'EAI_AGAIN'].includes(err?.code)) throw new DnsTimeout('timeout'); if (!none(err)) throw new DnsTimeout('timeout'); }
    if (!ok) ok = (await look(() => dns.resolve4(domain))) || (await look(() => dns.resolve6(domain)));
    cache.set(domain, { ok, at: now() }); return ok;
  };
}

export function createEmailSignIn({ store, secret, adminEmails = [], adminPasswordHash = null, restricted = false, dns = undefined, dnsTimeoutMs = undefined, secureCookie = true, unlockKey = null }) {
  if (!secret || String(secret).length < 32) throw new Error('SESSION_SECRET must be set to a long random value (npm run session-secret)');
  const admins = new Set(adminEmails.map(cleanEmail).filter(Boolean)); const domainOk = createDomainCheck({ dns, ...(dnsTimeoutMs ? { timeoutMs: dnsTimeoutMs } : {}) });
  const mac = (v) => createHmac('sha256', secret).update(String(v)).digest('base64url');
  /** The id a person is known by everywhere outside the sign-in records: a keyed hash of the email, never the email. */
  const hashedId = (email) => `u-${createHmac('sha256', secret).update(`person:${email}`).digest('hex').slice(0, 20)}`;
  const fails = new Map(); // admin password: key (email or ip) -> { n, until }
  const unlockTries = new Map(); // ip -> [times]
  const ipOf = (req) => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
  const browserOf = (req) => String(req.headers['user-agent'] || '').slice(0, 300);

  // ---------- the one cookie: { u: unlocked until, s: the session } with our signature ----------
  function read(req) {
    if (req._hdState) return req._hdState; let state = {};
    const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]+)\\.([A-Za-z0-9_-]{20,})`).exec(String(req.headers.cookie || ''));
    if (m) { const want = Buffer.from(mac(m[1])); const got = Buffer.from(m[2]); if (want.length === got.length && timingSafeEqual(want, got)) { try { state = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')) || {}; } catch { state = {}; } } }
    const now = Date.now(); if (!(state.u > now)) delete state.u; if (!(state.s && state.s.exp > now)) delete state.s;
    req._hdState = state; return state;
  }
  function write(state) {
    const now = Date.now(); const until = Math.max(state.u || 0, state.s?.exp || 0); const flags = `; HttpOnly; SameSite=Lax; Path=/${secureCookie ? '; Secure' : ''}`;
    if (!(until > now)) return `${COOKIE}=x${flags}; Max-Age=0`;
    const payload = Buffer.from(JSON.stringify(state)).toString('base64url'); return `${COOKIE}=${payload}.${mac(payload)}${flags}; Max-Age=${Math.floor((until - now) / 1000)}`;
  }
  const sessionOf = (req) => { const s = read(req).s; return s ? { personId: s.id, role: s.role === 'payer-reviewer' ? 'payer-medical-director' : s.role, patientId: s.pid ?? null, patientNumber: s.pn ?? null, admin: Boolean(s.adm), expires: s.exp } : null; };

  // ---------- the private unlock: with TEST_UNLOCK_KEY set, nothing answers until this browser has visited /unlock/<key> ----------
  const sameKey = (a, b) => { const x = createHash('sha256').update(String(a)).digest(); const y = createHash('sha256').update(String(b)).digest(); return timingSafeEqual(x, y); };
  const notFound = (res) => { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex' }); res.end('Not found'); return false; };
  const noteUnlock = (req, success, why = null) => store.transaction((tx) => tx.save('UnlockAttempt', { resourceType: 'UnlockAttempt', id: randomUUID(), at: tx.now(), ip: ipOf(req), browser: browserOf(req), success, result: success ? 'unlocked' : why || 'wrong-key' }, { updatedBy: 'unlock' })).catch((err) => console.error('unlock record:', err.message));
  /** Called before anything else. Returns true when the request may go on; otherwise it has already been answered. */
  async function gate(req, res) {
    res.setHeader('X-Robots-Tag', 'noindex'); res.setHeader('Cache-Control', 'private, no-store');
    if (!unlockKey) return true;
    const p = String(req.url || '').split('?')[0];
    if (p.startsWith('/unlock/') || p === '/unlock') {
      const ip = ipOf(req); const now = Date.now(); const tries = (unlockTries.get(ip) || []).filter((t) => now - t < HOUR);
      if (tries.length >= UNLOCK_TRIES) { unlockTries.set(ip, tries); await noteUnlock(req, false, 'rate-limited'); return notFound(res); }
      tries.push(now); unlockTries.set(ip, tries);
      let given = ''; try { given = decodeURIComponent(p.slice('/unlock/'.length)); } catch { given = ''; }
      if (!given || !sameKey(given, unlockKey)) { await noteUnlock(req, false); return notFound(res); }
      await noteUnlock(req, true); const state = { ...read(req), u: now + UNLOCK_MS };
      res.writeHead(302, { Location: '/', 'Set-Cookie': write(state), 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' }); res.end(); return false;
    }
    return read(req).u ? true : notFound(res);
  }
  const unlocked = (req) => !unlockKey || Boolean(read(req).u);

  async function record(req, result, { email = null, role = null, patientNumber = null } = {}) {
    await store.transaction((tx) => tx.save('LoginRecord', { resourceType: 'LoginRecord', id: randomUUID(), at: tx.now(), email: email ? String(email).slice(0, 254) : null, role, patientNumber, ip: ipOf(req), browser: browserOf(req), result }, { updatedBy: 'sign-in' })).catch((err) => console.error('sign-in record:', err.message));
  }
  const locked = (key) => { const f = fails.get(key); return Boolean(f && f.until && f.until > Date.now()); };
  const failed = (key) => { const f = fails.get(key) || { n: 0, until: 0 }; if (f.until && f.until <= Date.now()) { f.n = 0; f.until = 0; } f.n += 1; if (f.n >= LOCK_AFTER) f.until = Date.now() + LOCK_MS; fails.set(key, f); };

  /** The two checks on an email: its shape, then its domain. Returns the cleaned email. */
  async function checked(raw) {
    const email = cleanEmail(raw); if (!validFormat(email)) throw new HttpError(422, 'Please enter a real email address.', 'bad-email');
    let ok; try { ok = await domainOk(email.split('@')[1]); } catch { throw new HttpError(422, 'Couldn\'t check that email, try again.', 'email-check-failed'); }
    if (!ok) throw new HttpError(422, 'Please enter a real email address.', 'bad-email'); return email;
  }
  /** A patient for this session: one from the live record, preferring those with something released so the portal is not empty. */
  let released = null;
  async function pickPatient() {
    const all = await store.query('Patient', {}, { branch: 'main' }); if (!all.length) throw new HttpError(409, 'There are no patients yet, so nobody can sign in as a patient');
    if (!released || Date.now() - released.at > 10 * 60e3) { let refs = []; try { refs = (await store.raw().all("SELECT DISTINCT patient FROM resource_versions WHERE branch = 'main' AND patient IS NOT NULL AND resource_type IN ('Observation', 'DocumentReference', 'DiagnosticReport') AND (CAST(body AS TEXT) LIKE ? OR CAST(body AS TEXT) LIKE ?)", ['%"_released":true%', '%"_released": true%'])).map((r) => String(r.patient).replace(/^Patient\//, '')); } catch { refs = []; } released = { at: Date.now(), ids: new Set(refs) }; }
    const preferred = all.filter((p) => released.ids.has(p.id)); const pool = preferred.length ? preferred : all; const p = pool[randomBytes(4).readUInt32BE(0) % pool.length];
    return { id: p.id, number: mrnOf(p) || p.id.slice(0, 8) };
  }
  const present = (s) => ({ id: s.personId, role: s.role, label: s.admin ? 'Admin' : ROLE_LABELS[s.role], admin: s.admin, patientId: s.patientId, patientNumber: s.patientNumber, name: s.role === 'patient' ? `Patient ${s.patientNumber}` : null });

  async function signIn(req, body) {
    const ip = ipOf(req); const wantsAdmin = body?.role === 'admin'; let role = wantsAdmin ? 'administrator' : String(body?.role || '');
    let email; try { email = await checked(body?.email); } catch (err) { if (err.code === 'bad-email') await record(req, 'bad-email', { email: cleanEmail(body?.email).slice(0, 254) || null, role: wantsAdmin ? 'admin' : role || null }); throw err; }
    if (!wantsAdmin && !PERSON_ROLES.includes(role)) throw new HttpError(422, 'Choose a role');
    if (wantsAdmin) {
      // Checked again here, whatever the page showed: only a listed email may even try.
      if (!admins.has(email) || !adminPasswordHash) { await record(req, 'admin-refused', { email, role: 'admin' }); throw new HttpError(403, 'Admin sign-in failed', 'admin-refused'); }
      if (locked(`e:${email}`) || locked(`i:${ip}`)) { await record(req, 'locked-out', { email, role: 'admin' }); throw new HttpError(429, 'Too many wrong tries. Try again in 15 minutes.', 'locked-out'); }
      if (!(await verifyPassword(String(body?.password ?? ''), adminPasswordHash))) { failed(`e:${email}`); failed(`i:${ip}`); await record(req, 'wrong-admin-password', { email, role: 'admin' }); throw new HttpError(401, 'Admin sign-in failed', 'admin-failed'); }
      fails.delete(`e:${email}`); fails.delete(`i:${ip}`);
    }
    const patient = role === 'patient' ? await pickPatient() : null; const ms = wantsAdmin ? ADMIN_MS : SESSION_MS;
    const s = { id: hashedId(email), role, pid: patient?.id ?? null, pn: patient?.number ?? null, adm: wantsAdmin, exp: Date.now() + ms };
    await record(req, 'success', { email, role: wantsAdmin ? 'admin' : role, patientNumber: patient?.number ?? null });
    return { status: 200, body: { me: present({ personId: s.id, role, patientId: s.pid, patientNumber: s.pn, admin: wantsAdmin }) }, headers: { 'Set-Cookie': write({ ...read(req), s }) } };
  }
  /** Logging out ends the sign-in and keeps the browser unlocked. */
  async function signOut(req) {
    const s = sessionOf(req); if (s) await record(req, 'signed-out', { role: s.admin ? 'admin' : s.role, patientNumber: s.patientNumber });
    const { s: _gone, ...rest } = read(req); return { status: 200, body: { signedOut: true }, headers: { 'Set-Cookie': write(rest) } };
  }
  const mode = async (req) => { const s = sessionOf(req); return { email: true, demo: false, locked: true, restricted, roles: PERSON_ROLES.map((id) => ({ id, label: ROLE_LABELS[id] })), signedIn: Boolean(s), me: s ? present(s) : null }; };

  async function auth(req, url, body) {
    const p = url.pathname; const m = req.method;
    if ((p === '/auth/mode' || p === '/auth/me') && m === 'GET') return { status: 200, body: await mode(req) };
    // Asked when the email field loses focus: is this an address that may choose Admin? The list itself never leaves the server.
    if (p === '/auth/check-email' && m === 'POST') { const email = await checked(body?.email); return { status: 200, body: { ok: true, admin: admins.has(email) && Boolean(adminPasswordHash) } }; }
    if ((p === '/auth/signin' || p === '/auth/login') && m === 'POST') return signIn(req, body);
    if (p === '/auth/logout' && m === 'POST') return signOut(req);
    throw new HttpError(404, 'No such sign-in action');
  }
  /** Who the request comes from. A session gives the role and the hashed id; nothing else gets in. */
  async function apply(req) {
    const s = sessionOf(req);
    if (s) { req.headers['x-role'] = s.role; req.headers['x-user-id'] = s.personId; req.person = { id: s.personId, role: s.role, patientId: s.patientId, name: null, email: null, status: 'active', admin: s.admin }; return true; }
    return false;
  }

  // ---------- admin: the sign-in records and the unlock attempts ----------
  const csvCell = (v) => { const t = v == null ? '' : String(v); const risky = /^[=+\-@]/.test(t); return /[",\n\r]/.test(t) || risky ? `"${(risky ? `'${t}` : t).replace(/"/g, '""')}"` : t; };
  const csv = (name, head, rows) => ({ status: 200, raw: [head.join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\n'), headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}.csv"`, 'Cache-Control': 'no-store' } });
  const span = (q) => ({ from: q.get('from') ? new Date(q.get('from')).toISOString() : null, to: q.get('to') ? new Date(new Date(q.get('to')).getTime() + DAY - 1).toISOString() : null });
  async function signIns(q) {
    const f = { email: cleanEmail(q.get('email')), role: q.get('role') || '', result: q.get('result') || '', ...span(q) };
    return (await store.query('LoginRecord', { where: (r) => (!f.email || String(r.email || '').includes(f.email)) && (!f.role || r.role === f.role) && (!f.result || r.result === f.result) && (!f.from || r.at >= f.from) && (!f.to || r.at <= f.to) }))
      .sort((a, b) => String(b.at).localeCompare(String(a.at))).map((r) => ({ id: r.id, at: r.at, email: r.email, role: r.role, patientNumber: r.patientNumber, ip: r.ip, browser: r.browser, result: r.result }));
  }
  async function unlocks(q) {
    const f = { ip: String(q.get('ip') || '').trim(), result: q.get('result') || '', ...span(q) };
    return (await store.query('UnlockAttempt', { where: (r) => (!f.ip || String(r.ip || '').includes(f.ip)) && (!f.result || (f.result === 'success') === Boolean(r.success)) && (!f.from || r.at >= f.from) && (!f.to || r.at <= f.to) }))
      .sort((a, b) => String(b.at).localeCompare(String(a.at))).map((r) => ({ id: r.id, at: r.at, ip: r.ip, browser: r.browser, success: Boolean(r.success), result: r.result }));
  }
  /** Admin pages and admin routes answer 404 to anyone who is not a signed-in admin, as if they were not there. */
  async function admin(req, url) {
    const s = sessionOf(req); if (!s || !s.admin) return null;
    const p = url.pathname; const G = req.method === 'GET';
    if (p === '/admin/api/signins' && G) { const rows = await signIns(url.searchParams); return { status: 200, body: { records: rows.slice(0, 5000), total: rows.length, results: RESULTS, roles: ['admin', ...PERSON_ROLES] } }; }
    if (p === '/admin/api/signins.csv' && G) return csv('sign-ins', ['time', 'email', 'role', 'patient number', 'ip address', 'browser', 'result'], (await signIns(url.searchParams)).map((r) => [r.at, r.email, r.role, r.patientNumber, r.ip, r.browser, RESULTS[r.result] || r.result]));
    if (p === '/admin/api/unlocks' && G) { const rows = await unlocks(url.searchParams); return { status: 200, body: { records: rows.slice(0, 5000), total: rows.length, lockOn: Boolean(unlockKey) } }; }
    if (p === '/admin/api/unlocks.csv' && G) return csv('unlock-attempts', ['time', 'ip address', 'browser', 'result'], (await unlocks(url.searchParams)).map((r) => [r.at, r.ip, r.browser, r.success ? 'Unlocked' : r.result === 'rate-limited' ? 'Refused: too many tries' : 'Wrong key']));
    if (p.startsWith('/admin/api/')) return { status: 404, body: { error: 'Not found' } };
    return { page: true };
  }
  return { auth, apply, admin, gate, unlocked, sessionOf: async (req) => sessionOf(req), mode, hashedId, restricted };
}
