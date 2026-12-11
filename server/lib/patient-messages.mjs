// Patient messages around the chart: the live counters in the EHR top bar and the after-visit summary record.
//   GET  /api/counters        Draft Notes, Portal Notifications (unread patient messages, refill requests,
//                             appointment requests) and the Inbox total, with their lists.
//   POST /api/visit-summary   records that an after-visit summary was printed.
import { HttpError } from './http.mjs';
import { recordAction, LIVE_RUN_ID } from './audit.mjs';

const OPEN_TASK = ['requested', 'ready', 'accepted', 'in-progress'];
const taskCode = (t) => t.code?.coding?.[0]?.code;
const NOT_IN_INBOX = ['message-triage'];

export function createPatientMessages({ store }) {
  const COUNTED = ['DocumentReference', 'Communication', 'Task', 'Appointment', 'ServiceRequest', 'MedicationRequest']; const counterCache = new Map();
  async function counters(ctx) {
    const opts = { branch: ctx.branch, asOf: ctx.asOf };
    const [notes, comms, tasks, appts, service, meds] = await Promise.all(['DocumentReference', 'Communication', 'Task', 'Appointment', 'ServiceRequest', 'MedicationRequest'].map((t) => store.query(t, {}, opts)));
    const transcript = (d) => (d.type?.coding || []).some((c) => c.system === 'urn:hospital-desktop:doc-type' && c.code === 'transcript');
    const drafts = notes.filter((d) => (d.docStatus ?? 'preliminary') === 'preliminary' && d.status !== 'entered-in-error' && !transcript(d))
      .map((d) => ({ id: d.id, patient: d._patient, what: d.type?.text || d.type?.coding?.[0]?.display || 'Note', by: d.author?.[0]?.display ?? null, at: d.date ?? d._recordedAt, mine: d.author?.[0]?.display === ctx.actor.id }));
    const unread = comms.filter((c) => c.sender?.reference?.startsWith('Patient/') && !c.received).map((c) => ({ id: c.id, kind: 'message', patient: c.subject?.reference || c._patient, what: c.topic?.text || 'Message', urgent: c.priority === 'urgent' || c.priority === 'stat', at: c.sent ?? c._recordedAt }));
    const open = tasks.filter((t) => OPEN_TASK.includes(t.status));
    const refills = open.filter((t) => taskCode(t) === 'refill-request').map((t) => ({ id: t.id, kind: 'refill', patient: t.for?.reference, what: t.description || 'Refill request', at: t.authoredOn ?? t._recordedAt }));
    const apptTasks = open.filter((t) => taskCode(t) === 'appointment-request').map((t) => ({ id: t.id, kind: 'appointment', patient: t.for?.reference, what: t.description || 'Appointment request', at: t.authoredOn ?? t._recordedAt }));
    const apptAsked = appts.filter((a) => a.status === 'proposed' && (a.participant || []).some((p) => p.actor?.reference?.startsWith('Patient/') && p.status === 'accepted') && !(a.participant || []).some((p) => p.type?.[0]?.text === 'provider' && p.status === 'accepted'))
      .map((a) => ({ id: a.id, kind: 'appointment', patient: (a.participant || []).find((p) => p.actor?.reference?.startsWith('Patient/'))?.actor.reference, what: a.description || a.appointmentType?.text || 'Appointment request', at: a.created ?? a._recordedAt }));
    const cosign = [...service, ...meds].filter((o) => (o.extension || []).some((e) => e.url === 'urn:hospital-desktop:pending-cosign' && e.valueBoolean === true)).length;
    const queried = meds.filter((o) => (o.extension || []).some((e) => e.url === 'urn:hospital-desktop:queried' && e.valueString)).length;
    const items = [...unread, ...refills, ...apptTasks, ...apptAsked].sort((a, b) => String(b.at).localeCompare(String(a.at)));
    return { at: store.now(), draftNotes: { count: drafts.length, items: drafts.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 200) },
      portal: { count: items.length, messages: unread.length, refills: refills.length, appointments: apptTasks.length + apptAsked.length, items: items.slice(0, 200) },
      inbox: { total: unread.length + open.filter((t) => !NOT_IN_INBOX.includes(taskCode(t))).length + cosign + queried } };
  }

  return {
    async handle(req, url, body, ctx) {
      const parts = url.pathname.split('/').filter(Boolean).slice(1); const m = req.method;
      if (parts[0] === 'visit-summary' && m === 'POST') { // printing an after-visit summary is part of the record of the visit
        const patient = String(body?.patient || ''); if (!(await store.get('Patient', patient, { branch: ctx.branch }))) throw new HttpError(422, 'patient is required');
        await store.transaction((tx) => recordAction(tx, { runId: ctx.runId ?? LIVE_RUN_ID, actor: ctx.actor, kind: 'read', action: 'visit-summary.print', args: { patient }, branch: ctx.branch, patientRef: `Patient/${patient}`, entityRef: `Patient/${patient}`, description: 'after-visit summary printed' }));
        return { status: 200, body: { printed: true } }; }
      if (parts[0] === 'counters' && m === 'GET') {
        // Every EHR screen polls this, and it reads every note and order: keep the answer until one of those types changes.
        const mark = await store.changeMark(COUNTED); const key = `${ctx.branch}|${ctx.asOf ?? ''}|${ctx.actor.id}`; const hit = counterCache.get(key);
        if (hit && hit.mark === mark) return { status: 200, body: hit.body };
        const body = await counters(ctx); if (counterCache.size > 200) counterCache.clear(); counterCache.set(key, { mark, body });
        return { status: 200, body };
      }
      return null;
    },
  };
}
