// Drag handles for resizing: a column edge (the report beside a viewer) and a bottom edge (a strip above a viewer).
// The size is remembered in this browser under `key`. Double-click a handle to go back to the default size.
const read = (key) => { try { const v = Number(localStorage.getItem(key)); return Number.isFinite(v) && v > 0 ? v : null; } catch { return null; } };
const write = (key, v) => { try { if (v == null) localStorage.removeItem(key); else localStorage.setItem(key, String(Math.round(v))); } catch { /* ignore */ } };
const STYLE = `
.split-col { width: 9px; margin-left: -5px; cursor: col-resize; z-index: 6; justify-self: start; align-self: stretch; position: relative; touch-action: none; }
.split-row { height: 9px; margin-top: -4px; margin-bottom: -5px; cursor: row-resize; z-index: 6; position: relative; flex: none; touch-action: none; }
.split-col::after, .split-row::after { content: ''; position: absolute; background: var(--line); border-radius: 999px; opacity: 0; transition: opacity 0.12s; }
.split-col::after { top: 50%; left: 3px; width: 3px; height: 3rem; transform: translateY(-50%); }
.split-row::after { left: 50%; top: 3px; height: 3px; width: 3rem; transform: translateX(-50%); }
.split-col:hover::after, .split-row:hover::after, .split-col.drag::after, .split-row.drag::after { opacity: 1; background: var(--accent); }
html[data-embed] .split-col, html[data-embed] .split-row { display: none; }
`;
function ensureStyle() { if (!document.getElementById('split-style')) { const s = document.createElement('style'); s.id = 'split-style'; s.textContent = STYLE; document.head.append(s); } }
function handle({ cls, label, testid, key, sizeAt, apply, min, max }) {
  ensureStyle();
  const el = document.createElement('div'); el.className = cls; el.setAttribute('role', 'separator'); el.setAttribute('aria-label', label); el.title = `${label}. Double-click to reset.`; el.tabIndex = 0; el.dataset.testid = testid;
  const set = (px, save = true) => { const v = px == null ? null : Math.max(min(), Math.min(max(), px)); apply(v); if (save) write(key, v); window.dispatchEvent(new Event('resize')); };
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault(); el.setPointerCapture(e.pointerId); el.classList.add('drag');
    const move = (ev) => set(sizeAt(ev), false);
    const up = (ev) => { el.classList.remove('drag'); el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); set(sizeAt(ev)); };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up);
  });
  el.addEventListener('dblclick', () => set(null));
  const saved = read(key); if (saved) queueMicrotask(() => set(saved, false));
  return el;
}
/** The left edge of a right-hand column of `grid`: dragging changes that column's width. apply(px | null). */
export const columnSplitter = ({ grid, key, apply, label = 'Drag to resize', testid = 'split-col', min = 240 }) => handle({ cls: 'split-col', label, testid, key, apply, sizeAt: (e) => grid().getBoundingClientRect().right - e.clientX, min: () => min, max: () => Math.max(min, grid().getBoundingClientRect().width * 0.7) });
/** The bottom edge of `box`: dragging changes its height. apply(px | null). */
export const rowSplitter = ({ box, key, apply, label = 'Drag to resize', testid = 'split-row', min = 44 }) => handle({ cls: 'split-row', label, testid, key, apply, sizeAt: (e) => e.clientY - box().getBoundingClientRect().top, min: () => min, max: () => Math.max(min, window.innerHeight * 0.8) });
