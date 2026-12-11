// Shared UI helpers. Every interactive element gets a stable data-testid and
// an aria-label. Rendering depends only on the data passed in.
import { patientContext } from './context.js';
import { view, identity, FhirError, api } from './fhir.js';
import { ageInfo } from './age.js';
import { loadRoles, gate, readOnlyHere, leaveIfNotAllowed } from './roles.js';

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'testid') el.setAttribute('data-testid', value);
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'value') el.value = value;
    else if (value === true) el.setAttribute(key, '');
    else el.setAttribute(key, value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

// Empties an element. Its append skips null, undefined and false the way h() does, so a missing optional part never shows as the word "null".
export const clear = (el) => { el.replaceChildren(); return { append: (...kids) => { el.append(...kids.flat(Infinity).filter((k) => k != null && k !== false)); return el; } }; };
export const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

/**
 * A button. write: true disables it while viewing a past time and for a read-only role.
 * perm: [type, interaction] disables it, with the reason in the tooltip, when the current role may not do that write.
 * Controls are disabled with a reason, never hidden, so every role sees the same screen.
 */
export function btn(label, { testid, kind = '', onClick, write = false, small = false, title, disabled = false, perm } = {}) {
  const role = perm ? gate(...perm) : write && readOnlyHere() ? { disabled: true, title: 'This role is read-only here' } : {};
  const off = disabled || Boolean(role.disabled) || (write && view.readOnly);
  return h('button', {
    type: 'button', testid: testid || `btn-${slug(label)}`, 'aria-label': title || label, title: off && write && view.readOnly ? 'Read-only while viewing a past time' : role.title || title,
    class: [kind, small ? 'small' : ''].filter(Boolean).join(' ') || undefined, disabled: off,
    onClick: async (event) => {
      if (!onClick) return;
      const button = event.currentTarget;
      button.disabled = true;
      try { await onClick(event); } catch (err) { showError(err); } finally { if (button.isConnected) button.disabled = off; }
    },
  }, label);
}

export function badge(text, kind = '', testid) { return h('span', { class: `badge ${kind}`.trim(), testid }, text); }

export function toast(message, { error = false } = {}) {
  let host = document.getElementById('toasts');
  if (!host) { host = h('div', { id: 'toasts', role: 'status', 'aria-live': 'polite' }); document.body.append(host); }
  const el = h('div', { class: `toast${error ? ' error' : ''}`, testid: error ? 'toast-error' : 'toast' }, message);
  host.append(el);
  setTimeout(() => { el.style.opacity = '0'; setTimeout(() => el.remove(), 140); }, error ? 6000 : 3200);
}

export function showError(err) {
  console.warn(err);
  toast(err instanceof FhirError || err?.message ? err.message : 'Something went wrong', { error: true });
}

/** Opens a native dialog. actions: [{ label, kind, testid, onClick(close) }]. */
export function openDialog({ title, body, actions = [], testid = 'dialog', wide = false, danger = false, closable = true, onCancel = null }) {
  const dlg = h('dialog', { testid, class: [wide ? 'wide' : '', danger ? 'alert-danger' : ''].join(' ').trim() || undefined, 'aria-label': title });
  const close = () => { dlg.close(); dlg.remove(); };
  dlg.append(
    h('header', {}, h('h2', {}, title), closable ? h('button', { type: 'button', 'aria-label': 'Close', testid: `${testid}-close`, onClick: close }, '✕') : null),
    h('div', { class: 'body' }, body),
    h('footer', {}, actions.map((a) => btn(a.label, { kind: a.kind, testid: a.testid || `${testid}-${slug(a.label)}`, write: a.write, perm: a.perm, onClick: () => a.onClick(close) }))),
  );
  // Esc closes this dialog only; a dialog with unsaved changes may refuse (onCancel returns false) and ask first.
  dlg.addEventListener('cancel', (e) => { e.stopPropagation(); if (!closable || (onCancel && onCancel() === false)) { e.preventDefault(); return; } dlg.remove(); });
  document.body.append(dlg);
  dlg.showModal();
  return { dlg, close };
}

/** One labelled form control. Returns { el, get(), set(v), input }. */
export function field({ name, label, type = 'text', options = [], value = '', required = false, placeholder, wide = false, list, step, min, max, rows = 6, dictate = false, testid, readonly = false }) {
  const id = testid || `field-${slug(name)}`;
  let input;
  if (type === 'select') {
    input = h('select', { testid: id, 'aria-label': label, name }, options.map((o) => {
      const [v, t] = Array.isArray(o) ? o : [o, o];
      return h('option', { value: v, selected: String(v) === String(value) }, t);
    }));
  } else if (type === 'textarea') {
    input = h('textarea', { testid: id, 'aria-label': label, name, rows, placeholder });
    input.value = value ?? '';
  } else if (type === 'checkbox') {
    input = h('input', { type: 'checkbox', testid: id, 'aria-label': label, name, checked: Boolean(value) });
  } else {
    input = h('input', { type: type === 'typeahead' ? 'text' : type, testid: id, 'aria-label': label, name, placeholder, step, min, max, readonly, autocomplete: 'off' });
    input.value = value ?? '';
  }
  let datalist = null;
  if (list) {
    datalist = h('datalist', { id: `${id}-list` }, list.map((o) => h('option', { value: o })));
    input.setAttribute('list', `${id}-list`);
  }
  if (required) input.required = true;
  const get = () => (type === 'checkbox' ? input.checked : type === 'number' ? (input.value === '' ? null : Number(input.value)) : input.value.trim());
  const el = h('label', { class: `field${wide || type === 'textarea' ? ' wide' : ''}` },
    h('span', {}, label, required ? ' *' : ''), input, datalist, dictate ? dictationButton(input, id) : null);
  return { el, get, set: (v) => { if (type === 'checkbox') input.checked = Boolean(v); else input.value = v ?? ''; }, input, name };
}

/** A dialog built from field specs. onSubmit(values, helpers) may throw to show an error. */
export function formDialog({ title, fields, submitLabel = 'Save', onSubmit, testid = 'form', intro, wide = false, onChange }) {
  const controls = fields.filter(Boolean).map(field);
  const byName = Object.fromEntries(controls.map((c) => [c.name, c]));
  const error = h('div', { class: 'form-error', testid: `${testid}-error`, role: 'alert' });
  const extra = h('div', { testid: `${testid}-extra` });
  const values = () => Object.fromEntries(controls.map((c) => [c.name, c.get()]));
  let dirty = false;
  const form = h('form', { class: 'form', onInput: () => { dirty = true; onChange?.(values(), byName, extra); } }, controls.map((c) => c.el));
  // Leaving a form with changes asks first (task 1.5).
  const discard = (c) => { if (!dirty) { c(); return true; } confirmDialog({ title: 'Discard changes?', message: 'This form has unsaved changes.', confirmLabel: 'Discard', testid: `${testid}-discard` }).then((ok) => { if (ok) c(); }); return false; };
  const { dlg, close } = openDialog({
    title, testid, wide, onCancel: () => discard(() => { dlg.close(); dlg.remove(); }),
    body: [intro ? h('p', { class: 'muted' }, intro) : null, form, extra, error],
    actions: [
      { label: 'Cancel', testid: `${testid}-cancel`, onClick: (c) => discard(c) },
      { label: submitLabel, kind: 'primary', testid: `${testid}-submit`, onClick: async (c) => {
        error.textContent = '';
        if (!form.reportValidity()) return;
        try {
          const keepOpen = await onSubmit(values(), { controls: byName, extra, error, close: c });
          if (keepOpen !== false) c();
        } catch (err) {
          error.textContent = err.message || 'Could not save';
        }
      } },
    ],
  });
  onChange?.(values(), byName, extra);
  return { dlg, close, controls: byName, extra, error };
}

/** Asks for a typed reason. Resolves to the text, or null if cancelled. */
export function askReason({ title, label = 'Reason', submitLabel = 'Confirm', intro, testid = 'reason' }) {
  return new Promise((resolve) => {
    let done = false;
    const { dlg } = formDialog({
      title, intro, submitLabel, testid,
      fields: [{ name: 'reason', label, type: 'text', required: true, wide: true }],
      onSubmit: ({ reason }) => { if (reason.length < 3) throw new Error('Please type a reason (at least 3 characters)'); done = true; resolve(reason); },
    });
    dlg.addEventListener('close', () => { if (!done) resolve(null); });
  });
}

export function confirmDialog({ title, message, confirmLabel = 'Confirm', testid = 'confirm', kind = 'primary' }) {
  return new Promise((resolve) => {
    let answered = false;
    const { dlg } = openDialog({
      title, testid, body: h('p', {}, message),
      actions: [
        { label: 'Cancel', onClick: (c) => { c(); } },
        { label: confirmLabel, kind, testid: `${testid}-ok`, onClick: (c) => { answered = true; resolve(true); c(); } },
      ],
    });
    dlg.addEventListener('close', () => { if (!answered) resolve(false); });
  });
}

/** columns: [{ label, render(row), cls }]. groups: optional (row) => group label. */
export function table({ columns, rows, onRow, testid = 'table', empty = 'Nothing to show', rowId = (r) => r.id, group, selected }) {
  if (!rows.length) return h('div', { class: 'tablewrap' }, h('table', { testid }, h('thead', {}, h('tr', {}, columns.map((c) => h('th', { class: c.cls }, c.label)))), h('tbody', {}, h('tr', {}, h('td', { colspan: columns.length, class: 'empty', testid: `${testid}-empty` }, empty)))));
  const body = h('tbody', {});
  let last = null;
  for (const row of rows) {
    const g = group?.(row);
    if (group && g !== last) { last = g; body.append(h('tr', { class: 'group' }, h('td', { colspan: columns.length }, g))); }
    const tr = h('tr', {
      class: [onRow ? 'clickable' : '', selected && selected === rowId(row) ? 'selected' : ''].join(' ').trim() || undefined,
      testid: `${testid}-row-${rowId(row)}`, tabindex: onRow ? 0 : undefined,
      onClick: onRow ? (e) => { if (!e.target.closest('button, a, input, select')) onRow(row); } : undefined,
      onKeydown: onRow ? (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) onRow(row); } : undefined,
    }, columns.map((c) => h('td', { class: c.cls }, c.render(row))));
    body.append(tr);
  }
  return h('div', { class: 'tablewrap' }, h('table', { testid }, h('thead', {}, h('tr', {}, columns.map((c) => h('th', { class: c.cls }, c.label)))), body));
}

export const card = (title, ...children) => h('section', { class: 'card', testid: `card-${slug(title)}` }, h('h3', {}, title), ...children);
export const kv = (pairs) => h('dl', { class: 'kv' }, pairs.filter((p) => p && p[1] !== undefined && p[1] !== null && p[1] !== '').flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]));

// Dates. All display uses the browser's local time zone, 24-hour clock.
const pad = (n) => String(n).padStart(2, '0');
export function fmtDate(iso) { if (!iso) return ''; const d = new Date(iso); return Number.isNaN(d.getTime()) ? String(iso) : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
export function fmtTime(iso) { const d = new Date(iso); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; }
export function fmtDateTime(iso) { return iso ? `${fmtDate(iso)} ${fmtTime(iso)}` : ''; }
export const toLocalInput = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
// Ages come from the server (GET /api/ages), which works them out as of each patient's reference date:
// the as-of time when viewing a past time, the latest encounter or anchor year for a date-shifted source, otherwise today.
const ageCache = new Map();
const ageKey = (id) => `${id}|${view.asOf || ''}|${view.branch}`;
/** Fetch the ages for these patients (documents or ids) before drawing them. Safe to call often. */
export async function loadAges(patients) {
  const ids = [...new Set((patients || []).map((p) => (typeof p === 'string' ? p : p?.id)).filter(Boolean))].filter((id) => !ageCache.has(ageKey(id)));
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    try { const out = await api.get('/api/ages', { ids: chunk.join(',') }); for (const id of chunk) ageCache.set(ageKey(id), out.ages?.[id] ?? null); } catch { /* the page falls back to the local rule below */ }
  }
}
/** "62 y", or "62 y (as of 2180)" when the reference date is not today. Takes a patient (preferred) or a birth date. Never negative. */
export function age(patientOrBirthDate, at = null) {
  const p = typeof patientOrBirthDate === 'object' && patientOrBirthDate ? patientOrBirthDate : { birthDate: patientOrBirthDate };
  const known = p.id ? ageCache.get(ageKey(p.id)) : null;
  if (known) return known.label;
  return ageInfo(p, { asOf: at || view.asOf || null }).label;
}
/**
 * The birth date as people should read it. Some sources (MIMIC) move every date about a century ahead, so a stored
 * birth date can read 2075. For such a patient the year is moved back by however far the reference date is ahead of
 * this year, so the date reads like a real one and agrees with the age shown. Other patients show their date as stored.
 */
export function shownBirthDate(p) {
  return String(p?.birthDate || '').slice(0, 10);
}
/** A span with the shown birth date, corrected once the server has worked out the patient's reference date. */
export function bornSpan(p) {
  const el = h('span', { testid: 'patient-born' }, shownBirthDate(p));
  if (p?.id && p.birthDate) loadAges([p]).then(() => { el.textContent = shownBirthDate(p); });
  return el;
}
/** A span that shows the patient's age as soon as the server has worked it out. */
export function ageSpan(p, { suffix = '' } = {}) {
  const el = h('span', { testid: 'patient-age' }, age(p) + (age(p) ? suffix : ''));
  if (p?.id) loadAges([p]).then(() => { el.textContent = age(p) + (age(p) ? suffix : ''); });
  return el;
}
export function relativeGroup(iso, now = new Date()) {
  const days = (now - new Date(iso)) / 86400000;
  if (days < 0) return 'Upcoming';
  if (days < 7) return 'Recent';
  if (days < 180) return 'Last 6 months';
  if (days < 365) return '6 months ago';
  const years = Math.floor(days / 365);
  return years === 1 ? '1 year ago' : `${years} years ago`;
}

export const encodeText = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
export const decodeText = (b64) => { try { return new TextDecoder().decode(Uint8Array.from(atob(b64 || ''), (c) => c.charCodeAt(0))); } catch { return ''; } };

/**
 * Dictation into a text field using the browser's speech recognition, when
 * the browser has it. Some browsers send audio to a cloud speech service, so
 * the first use in a session asks for confirmation.
 */
/** A Dictate button. `input` is a field, or a function that returns the field to write into at that moment
 * (one button for several fields: what is said goes wherever the reader last clicked). */
export function dictationButton(input, id) {
  const target = () => (typeof input === 'function' ? input() : input);
  const Recognition = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
  let active = null;
  const button = btn('Dictate', {
    testid: `${id}-dictate`, small: true, disabled: !Recognition,
    title: 'Dictate into this field',
    onClick: async () => {
      if (!Recognition) { toast('Dictation is not available in this browser.', { error: true }); return; }
      if (active) { active.stop(); return; }
      if (!sessionStorage.getItem('hd.dictation-ok')) {
        const ok = await confirmDialog({ title: 'Use browser dictation?', message: 'Dictation uses your browser\'s speech recognition. In some browsers the audio is processed by an online service. Only use it with synthetic content.', confirmLabel: 'Start dictation', testid: 'dictation-consent' });
        if (!ok) return;
        sessionStorage.setItem('hd.dictation-ok', '1');
      }
      active = new Recognition();
      active.continuous = true;
      active.interimResults = false;
      active.onresult = (e) => {
        for (let i = e.resultIndex; i < e.results.length; i += 1) {
          const said = e.results[i][0].transcript.trim();
          target().value += `${target().value && !/\s$/.test(target().value) ? ' ' : ''}${said}`;
        }
        target().dispatchEvent(new Event('input', { bubbles: true }));
      };
      active.onend = () => { active = null; button.textContent = 'Dictate'; };
      active.onerror = () => { toast('Dictation stopped', { error: true }); };
      button.textContent = 'Stop dictation';
      active.start();
    },
  });
  button.style.marginTop = '0.375rem';
  const note = h('span', { class: 'muted small', testid: `${id}-dictate-warning`, style: 'margin-left:0.5rem' }, 'Warning: Chrome sends dictation audio to an external speech service. Use synthetic content only.');
  return h('div', {}, button, note);
}

/** Theme, role selector and patient context for one app. */
export async function initApp({ app, crumbs = null }) {
  const root = document.documentElement;
  root.dataset.app = app;
  // Opened in a desktop window (?window=1): the window's title bar names the app.
  if (new URLSearchParams(location.search).has('window')) root.dataset.window = '1';
  const unsavedChecks = new Set();
  window.addEventListener('beforeunload', (e) => { if ([...unsavedChecks].some((f) => { try { return f(); } catch { return false; } })) { e.preventDefault(); e.returnValue = ''; } });
  if (crumbs) mountCrumbs(crumbs);
  const themeKey = `hd.theme.${app}`;
  const applyTheme = (t) => { root.dataset.theme = t; };
  let theme = 'light';
  try { theme = localStorage.getItem(themeKey) || (app === 'pacs' ? 'dark' : 'light'); } catch { /* ignore */ }
  applyTheme(theme);

  const roles = (await loadRoles()).roles;
  // An app the role has no use for is not shown on the desktop; opened directly, it hands over to the role's landing page.
  if (leaveIfNotAllowed(app)) await new Promise(() => {});
  const themeToggle = h('button', { type: 'button', testid: 'theme-toggle', 'aria-label': 'Toggle light or dark theme', title: 'Toggle theme', onClick: () => {
    theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(theme);
    try { localStorage.setItem(themeKey, theme); } catch { /* ignore */ }
  } }, '◐');
  // With the hosted sign-in the role comes from the session and cannot be switched here: the top bar shows who is signed in and a Log out button.
  let session = null; try { const m = await (await fetch('/auth/mode')).json(); if (m.email) { if (!m.signedIn) { (window.top || window).location.href = '/'; return new Promise(() => {}); } session = m.me; identity.role = m.me.role; identity.user = m.me.id; if (m.me.patientId) { try { localStorage.setItem('hd.patient', m.me.patientId); } catch { /* ignore */ } } }
  } catch { /* an older server */ }
  const sessionBox = session ? h('span', { class: 'toolbar', testid: 'session-box', style: 'margin:0;gap:0.5rem;flex-wrap:nowrap' }, h('span', { class: 'muted small', testid: 'signed-in-as' }, session.role === 'patient' ? `Signed in as patient ${session.patientNumber}` : session.label),
    h('button', { type: 'button', class: 'small', testid: 'logout', 'aria-label': 'Log out', onClick: async () => { try { await fetch('/auth/logout', { method: 'POST' }); } catch { /* ignore */ } try { localStorage.removeItem('hd.session'); localStorage.removeItem('hd.patient'); } catch { /* ignore */ } (window.top || window).location.href = '/'; } }, 'Log out')) : null;
  const roleSelect = sessionBox || h('select', { testid: 'role-select', 'aria-label': 'Work as', style: 'width:auto', onChange: (e) => {
    identity.role = e.target.value;
    if (leaveIfNotAllowed(app)) return;
    window.dispatchEvent(new Event('hd:role'));
  } }, roles.map((r) => h('option', { value: r.id, selected: r.id === identity.role }, r.label)));
  mountEmptyHospitalNote();
  return { session, roles, themeToggle, roleSelect, unsaved: (fn) => { unsavedChecks.add(fn); return () => unsavedChecks.delete(fn); } };
}

/**
 * Back arrow and breadcrumb for every screen deeper than the app's home (task 1.5), from the hash.
 * crumbs: { app: 'EHR', home: 'dashboard', names: { worklist: 'Tasks' }, resolve(segments, query) → [[label, hash], ...] | null }.
 * Ids in the hash are named after the page's own heading or patient banner once it has rendered.
 */
export function mountCrumbs({ app, home, names = {}, resolve = null }) {
  let up = `#/${home}`;
  const trail = h('span', { class: 'trail', style: 'display:flex;align-items:center;gap:0.375rem;overflow:hidden' });
  // The back button is never rebuilt, so a click lands even while the trail is being renamed.
  const bar = h('div', { class: 'crumbs', testid: 'crumbs', role: 'navigation', 'aria-label': 'Where you are', hidden: true }, h('button', { type: 'button', class: 'back', testid: 'crumb-back', 'aria-label': 'Back one level', title: 'Back', onClick: () => { location.hash = up; } }, '‹'), trail);
  document.body.prepend(bar);
  const pretty = (seg) => names[seg] || seg.replace(/[-_]+/g, ' ').replace(/^\w/, (m) => m.toUpperCase());
  const idLike = (seg) => /^[0-9a-f-]{8,}$|^st-|^\d{3,}$/i.test(seg);
  const heading = () => document.querySelector('[data-testid="patient-name"], #app h1, #app h2')?.textContent?.trim().slice(0, 60) || null;
  let lastKey = null;
  const draw = () => {
    const [path, qs] = location.hash.replace(/^#\/?/, '').split('?');
    const segments = path.split('/').filter(Boolean);
    const atHome = !segments.length || (segments.length === 1 && segments[0] === home);
    let parts = atHome ? null : (resolve ? resolve(segments, new URLSearchParams(qs || '')) : null);
    if (!atHome && !parts) parts = segments.map((seg, i) => [idLike(seg) ? (heading() || 'Details') : pretty(seg), `#/${segments.slice(0, i + 1).join('/')}`]);
    bar.hidden = !parts || !parts.length;
    if (bar.hidden) { clear(trail); lastKey = null; return; }
    const chain = [[app, `#/${home}`], ...parts];
    const key = JSON.stringify(chain);
    if (key === lastKey) return;
    lastKey = key;
    up = chain[chain.length - 2][1];
    clear(trail).append(...chain.flatMap(([label, hash], i) => [i ? h('span', { class: 'sep' }, '›') : null, i === chain.length - 1 ? h('span', { class: 'here', testid: `crumb-${i}` }, label) : h('a', { href: hash, testid: `crumb-${i}`, 'aria-label': `Go to ${label}` }, label)]).filter(Boolean));
  };
  window.addEventListener('hashchange', draw);
  let timer = null;
  new MutationObserver(() => { if (bar.hidden) return; clearTimeout(timer); timer = setTimeout(draw, 150); }).observe(document.getElementById('app') || document.body, { childList: true, subtree: true });
  draw();
  bar.redraw = draw; // a page that renders its own names redraws at once
  return bar;
}

/** The strip under the top bar: time travel or branch, when not on the live chart. */
export function timeStrip() {
  return h('div', { class: 'strips' }, timeOnly());
}
function timeOnly() {
  if (view.live) return null;
  const parts = [];
  if (view.asOf) parts.push(`Viewing the chart as of ${fmtDateTime(view.asOf)}. Read-only.`);
  if (view.branch !== 'main') parts.push(view.branch.startsWith('sandbox-') ? `Practice copy (${view.branch}). Nothing here reaches the live chart.` : `Branch: ${view.branch}`);
  const back = view.branch !== 'main' ? h('button', { type: 'button', class: 'small', testid: 'return-to-live', 'aria-label': 'Return to the live chart', onClick: () => {
    view.set({ branch: 'main', asOf: null });
    const url = new URL(location.href); url.searchParams.delete('branch'); location.href = url.toString(); if (url.search === location.search) location.reload();
  } }, 'Return to the live chart') : null;
  const text = h('span', {}, parts.join('  ·  '));
  return h('div', { class: 'strip', testid: 'time-strip', role: 'status' }, text, back);
}

/**
 * The release ships with no data. Until a patient is loaded every app says so in one plain line, and lists
 * simply show as empty. The check is repeated as the person moves about, and stops once a patient exists.
 */
function mountEmptyHospitalNote() {
  const note = h('div', { class: 'nopatients', testid: 'no-patients', role: 'status', hidden: true }, 'No patients yet. Import data to begin.');
  document.body.append(note);
  let done = false;
  const check = async () => {
    if (done) return;
    try { if (/^payer-/.test(localStorage.getItem('hd.role') || '')) return; } catch { /* no storage */ }
    try { const b = await api.get('/fhir/R4/Patient', { _count: 1 }); const any = (b.entry || []).length > 0; note.hidden = any; done = any; } catch { /* a role that may not list patients: no note */ }
  };
  check(); window.addEventListener('hashchange', check); window.addEventListener('focus', check);
}
