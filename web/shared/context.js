// Shared patient context. Selecting a patient in one app switches every open
// app, through a BroadcastChannel.
const KEY = 'hd.patient';
const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('hospital-desktop-context');
const listeners = new Set();
const read = () => { try { return localStorage.getItem(KEY) || null; } catch { return null; } };
// The in-memory value is authoritative for this tab. It starts from storage
// (so a new tab opens on the current patient) and then follows broadcasts,
// because storage can lag behind a broadcast from another tab.
let local = read();

if (channel) {
  channel.onmessage = (event) => {
    if (event.data?.type !== 'patient') return;
    local = event.data.id;
    listeners.forEach((fn) => fn(local, { remote: true }));
  };
}

export const patientContext = {
  /** The current patient id, or null. */
  get() { return local; },

  /** Sets the patient for this app and every other open app. */
  set(id, { broadcast = true } = {}) {
    if (id === this.get()) return;
    local = id;
    try { if (id) localStorage.setItem(KEY, id); else localStorage.removeItem(KEY); } catch { /* ignore */ }
    if (broadcast && channel) channel.postMessage({ type: 'patient', id });
    listeners.forEach((fn) => fn(id, { remote: false }));
  },

  onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
};
