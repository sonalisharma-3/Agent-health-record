// Admin: who signed in, and who tried the private unlock link. Emails and IP addresses are shown only here.
// The server answers 404 for this page and its data to anyone who is not a signed-in admin.
import { h, clear, btn, badge, table, fmtDateTime, showError } from '/shared/ui.js';

const root = document.getElementById('app');
const get = async (path) => { const r = await fetch(path); if (!r.ok) throw new Error(r.status === 404 ? 'This page is not available.' : `Could not load (${r.status})`); return r.json(); };
const state = { tab: 'signins', f: { email: '', role: '', result: '', from: '', to: '', ip: '' } };
const query = (keys) => { const q = new URLSearchParams(); for (const k of keys) if (state.f[k]) q.set(k, state.f[k]); const s = q.toString(); return s ? `?${s}` : ''; };
const input = (key, label, type = 'text') => h('label', { class: 'field', style: 'margin:0' }, h('span', {}, label), h('input', { type, value: state.f[key], testid: `filter-${key}`, 'aria-label': label, style: 'width:auto', onChange: (e) => { state.f[key] = e.target.value.trim(); render(); } }));
const select = (key, label, options) => h('label', { class: 'field', style: 'margin:0' }, h('span', {}, label), h('select', { testid: `filter-${key}`, 'aria-label': label, style: 'width:auto', onChange: (e) => { state.f[key] = e.target.value; render(); } }, [['', 'All'], ...options].map(([v, t]) => h('option', { value: v, selected: state.f[key] === v }, t))));
// The CSV is fetched and saved by this browser; nothing is written on the server.
const download = async (path, name) => { try { const r = await fetch(path); if (!r.ok) throw new Error(`Could not export (${r.status})`); const url = URL.createObjectURL(await r.blob()); const a = document.createElement('a'); a.href = url; a.download = name; document.body.append(a); a.click(); a.remove(); URL.revokeObjectURL(url); } catch (err) { showError(err); } };
const KIND = { success: 'ok', 'bad-email': 'warn', 'admin-refused': 'danger', 'wrong-admin-password': 'danger', 'locked-out': 'danger', 'signed-out': '' };

async function signIns() {
  const keys = ['email', 'role', 'result', 'from', 'to']; const d = await get(`/admin/api/signins${query(keys)}`);
  return [h('div', { class: 'toolbar', style: 'flex-wrap:wrap;align-items:flex-end;gap:0.75rem' }, input('email', 'Email contains'), select('role', 'Role', d.roles.map((r) => [r, r])), select('result', 'Result', Object.entries(d.results)), input('from', 'From', 'date'), input('to', 'To', 'date'),
    btn('Export CSV', { testid: 'signins-export', onClick: () => download(`/admin/api/signins.csv${query(keys)}`, 'sign-ins.csv') })),
  h('p', { class: 'muted', testid: 'signins-count' }, `${d.total} sign-in record${d.total === 1 ? '' : 's'}${d.total > d.records.length ? `, showing the newest ${d.records.length}` : ''}.`),
  table({ testid: 'signins-table', rows: d.records, empty: 'No sign-ins match', columns: [{ label: 'Time', render: (r) => fmtDateTime(r.at) }, { label: 'Email', render: (r) => r.email || '' }, { label: 'Role', render: (r) => r.role || '' }, { label: 'Patient number', cls: 'mono', render: (r) => r.patientNumber || '' }, { label: 'IP address', cls: 'mono', render: (r) => r.ip }, { label: 'Browser', render: (r) => h('span', { class: 'small', title: r.browser }, String(r.browser || '').slice(0, 60)) }, { label: 'Result', render: (r) => badge(d.results[r.result] || r.result, KIND[r.result] || '') }] })];
}
async function unlocks() {
  const keys = ['ip', 'result', 'from', 'to']; const d = await get(`/admin/api/unlocks${query(keys)}`);
  return [h('p', { class: 'muted', testid: 'unlock-state' }, d.lockOn ? 'The private unlock is on: nobody reaches the sign-in page without the unlock link.' : 'The private unlock is off: the sign-in page is open.'),
    h('div', { class: 'toolbar', style: 'flex-wrap:wrap;align-items:flex-end;gap:0.75rem' }, input('ip', 'IP address contains'), select('result', 'Result', [['success', 'Unlocked'], ['failed', 'Refused']]), input('from', 'From', 'date'), input('to', 'To', 'date'),
      btn('Export CSV', { testid: 'unlocks-export', onClick: () => download(`/admin/api/unlocks.csv${query(keys)}`, 'unlock-attempts.csv') })),
    h('p', { class: 'muted', testid: 'unlocks-count' }, `${d.total} unlock attempt${d.total === 1 ? '' : 's'}.`),
    table({ testid: 'unlocks-table', rows: d.records, empty: 'No unlock attempts match', columns: [{ label: 'Time', render: (r) => fmtDateTime(r.at) }, { label: 'IP address', cls: 'mono', render: (r) => r.ip }, { label: 'Browser', render: (r) => h('span', { class: 'small', title: r.browser }, String(r.browser || '').slice(0, 80)) }, { label: 'Result', render: (r) => badge(r.success ? 'Unlocked' : r.result === 'rate-limited' ? 'Refused: too many tries' : 'Wrong key', r.success ? 'ok' : 'danger') }] })];
}
async function render() {
  let body; try { body = await (state.tab === 'signins' ? signIns() : unlocks()); } catch (err) { body = [h('div', { class: 'card empty', testid: 'admin-error' }, err.message)]; }
  const tab = (id, label) => h('button', { type: 'button', role: 'tab', testid: `admin-tab-${id}`, 'aria-label': label, 'aria-selected': String(state.tab === id), onClick: () => { state.tab = id; state.f.result = ''; render(); } }, label);
  clear(root).append(h('div', { class: 'topbar' }, h('button', { type: 'button', class: 'small', testid: 'admin-back', 'aria-label': 'Back to the desktop', onClick: () => { location.href = '/'; } }, '← Desktop'), h('span', { class: 'appname' }, 'Admin'), h('span', { class: 'spacer', style: 'flex:1' }),
    h('button', { type: 'button', class: 'small', testid: 'logout', 'aria-label': 'Log out', onClick: async () => { await fetch('/auth/logout', { method: 'POST' }).catch(() => {}); location.href = '/'; } }, 'Log out')),
  h('main', { class: 'content' }, h('div', { class: 'page-head' }, h('h1', {}, state.tab === 'signins' ? 'Sign-ins' : 'Unlock attempts')), h('div', { class: 'seg', role: 'tablist', 'aria-label': 'Admin pages', style: 'margin-bottom:0.875rem' }, tab('signins', 'Sign-ins'), tab('unlocks', 'Unlock attempts')), ...body));
}
render();
