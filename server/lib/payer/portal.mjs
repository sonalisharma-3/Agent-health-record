// The payer's portal (web/payer): what a signed-in provider office or the insurer's own staff look up on the
// insurer's website. Member search, eligibility and benefits, deductibles and maximums, authorization status and
// the list of things that need action. Everything is read from records that already exist: the insurer's member
// and plan records, and each side's own authorization and claim records. Members are shown by number only.
import { HttpError, strip, money, day } from './common.mjs';
import { PLAN_TYPES, emptyAccumulators } from './plans.mjs';
import * as ref from './reference.mjs';

const SERVICES = [['office', 'Office visit', 'Physician services'], ['specialist', 'Specialist visit', 'Physician services'], ['emergency', 'Emergency services', 'Hospital services'], ['inpatient', 'Hospital inpatient', 'Hospital services'], ['outpatient', 'Hospital outpatient', 'Hospital services'], ['imaging', 'Imaging', 'Special services'], ['pharmacy', 'Prescription drugs', 'Prescription drugs']];
const PLACES = { 11: 'Office', 19: 'Hospital clinic', 21: 'Inpatient', 22: 'Hospital outpatient', 23: 'Emergency department', 24: 'Surgery center' };
const KINDS = { initial: 'Before the service', 'prior-auth': 'Before the service', retro: 'After urgent care (retro)', concurrent: 'Hospital stay (concurrent)', 'post-acute': 'Care after discharge', extension: 'Extension' };
const SOON = 3 * 864e5;
const span = (ms) => (ms == null ? null : ms >= 864e5 ? `${Math.round(ms / 864e5)} days` : `${Math.round(ms / 36e5)} hours`);
const bare = (v) => String(v || '').trim().replace(/^patient\s*/i, '').toUpperCase();

export function createPortal(c, { plans, auths, claims }) {
  const { list, get, now, sideOf } = c;
  const staff = (ctx) => { const side = sideOf(ctx); if (side === 'patient') throw new HttpError(403, 'This portal is for provider offices and the insurer'); return side; };
  const leftMs = (ctx, deadline) => (deadline ? Date.parse(deadline) - Date.parse(now(ctx)) : null);
  const planMap = async (ctx) => new Map((await list(ctx, 'InsPlan')).map((p) => [p.id, strip(p)]));
  const inNetwork = (plan, npi) => (npi ? Boolean(plan.network?.all || plan.network?.npis?.includes(npi) || (ref.npi(npi) && plan.network?.states?.includes(ref.npi(npi).state))) : null);
  const policyRow = (m, plan, on, order) => ({ memberId: m.id, plan: m.plan, planName: plan?.name ?? m.plan, insurer: plan?.insurer ?? null, planType: PLAN_TYPES[plan?.type]?.label ?? null, coverageType: 'Medical', start: day(m.start), end: m.end ? day(m.end) : null, active: m.status === 'active' && day(m.start) <= on && (!m.end || on <= day(m.end)), payerStatus: order === 1 ? 'Primary' : order ? 'Secondary' : null });
  const orders = async (ctx) => new Map((await list(ctx, 'InsCoverage', (x) => x.memberId && x.status === 'active')).map((x) => [x.memberId, x.order]));

  /** What needs action, as counts. Each side sees its own work; an administrator sees both. */
  async function home(ctx) {
    const side = staff(ctx); const groups = []; const prof = await plans.profile(ctx);
    const add = (forSide, group, id, title, rows, note, hash) => { const soon = rows.filter((r) => r.ms != null && r.ms < SOON).length; groups.push({ side: forSide, group, id, title, count: rows.length, soon, note: soon ? 'Some of these are due within 3 days' : note, hash }); };
    if (['hospital', 'any'].includes(side)) {
      const au = (await list(ctx, 'InsAuth')).map(strip).map((a) => ({ ...a, ms: ['submitted', 'pended', 'info-requested'].includes(a.status) ? leftMs(ctx, a.deadline) : null }));
      add('provider', 'Prior authorizations', 'auth-info', 'More clinical records needed', au.filter((a) => a.status === 'info-requested'), 'The insurer is waiting for records', '#/status/info-requested');
      add('provider', 'Prior authorizations', 'auth-open', 'Waiting for a decision', au.filter((a) => ['submitted', 'pended'].includes(a.status)), 'Sent and not yet decided', '#/status/open');
      add('provider', 'Prior authorizations', 'auth-denied', 'Not approved', au.filter((a) => a.status === 'denied').map((a) => ({ ...a, ms: null })), 'These can be appealed from the EHR Insurance desk', '#/status/denied');
      let cl = []; try { cl = await claims.hospitalClaims(ctx, {}); } catch { /* no claims yet */ }
      add('provider', 'Claims', 'claim-rejected', 'Rejected claims', cl.filter((k) => k.status === 'rejected'), 'Returned before review: correct and send again', null);
      add('provider', 'Claims', 'claim-denied', 'Denied or partly paid claims', cl.filter((k) => ['denied', 'partially-paid', 'downgraded'].includes(k.status)), 'Reconsideration or appeal', null);
    }
    if (['insurer', 'any'].includes(side)) {
      const cases = (await list(ctx, 'InsCase', (k) => auths.OPEN.includes(k.status))).map(strip).map((k) => ({ ...k, ms: k.status === 'info-requested' ? null : leftMs(ctx, k.deadline) }));
      const of = (kinds) => cases.filter((k) => kinds.includes(k.kind) && k.status !== 'info-requested');
      add('insurer', 'Reviews', 'q-prior-auth', 'Prior authorization', of(['prior-auth', 'retro']), 'Requests waiting for review', '#/prior-auth');
      add('insurer', 'Reviews', 'q-concurrent', 'Hospital stays', of(['concurrent']), 'Admissions and continued stays', '#/concurrent');
      add('insurer', 'Reviews', 'q-post-acute', 'Care after discharge', of(['post-acute']), 'Requests waiting for review', '#/post-acute');
      add('insurer', 'Reviews', 'q-info', 'Waiting on the hospital', cases.filter((k) => k.status === 'info-requested'), 'Records were asked for; the clock is paused', '#/status/info-requested');
      add('insurer', 'Claims and appeals', 'q-claims', 'Claims stopped for a person', (await claims.claimsQueue(ctx, {})).map((k) => ({ ms: k.timeLeftMs ?? null })), 'Pended by an edit or a flag', '#/claims');
      add('insurer', 'Claims and appeals', 'q-appeals', 'Open appeals', (await auths.appeals(ctx, { open: true })).map((k) => ({ ms: k.timeLeftMs ?? null })), 'Waiting for a decision', '#/appeals');
    }
    return { side, provider: prof ? { npi: prof.npi, kind: prof.kind, state: prof.state ?? ref.npi(prof.npi)?.state ?? null } : null, groups, total: groups.reduce((n, g) => n + g.count, 0) };
  }

  /** Member search. Each member needs at least two of: member ID, date of birth, patient number. Up to 20 at once. */
  async function search(ctx, body) {
    staff(ctx); const asked = (body?.members || []).slice(0, 20); if (!asked.length) throw new HttpError(422, 'Enter at least one member to search for');
    const on = day(body?.date || now(ctx)); const all = (await list(ctx, 'InsMember')).map(strip); const pm = await planMap(ctx); const ord = await orders(ctx);
    const results = asked.map((q, i) => {
      const memberId = String(q?.memberId || '').trim(); const birthDate = q?.birthDate ? day(q.birthDate) : ''; const num = bare(q?.patientNumber);
      const query = { memberId, birthDate, patientNumber: num };
      if ([memberId, birthDate, num].filter(Boolean).length < 2) return { n: i + 1, query, error: 'Give at least two of: member ID, date of birth, patient number', matches: [] };
      const hit = all.filter((m) => (!memberId || m.id === memberId) && (!birthDate || day(m.birthDate) === birthDate) && (!num || bare(m.patientNumber) === num));
      const matches = [...new Set(hit.map((m) => m.patientNumber))].map((pn) => { const mine = all.filter((m) => m.patientNumber === pn).sort((x, y) => (ord.get(x.id) || 9) - (ord.get(y.id) || 9)); return { patientNumber: pn, birthDate: day(mine[0].birthDate), gender: mine[0].gender ?? null, policies: mine.map((m) => policyRow(m, pm.get(m.plan), on, ord.get(m.id))) }; });
      return { n: i + 1, query, matches };
    });
    return { date: on, results };
  }

  /** Eligibility details for one member on one date: who they are (by number), the policy, the provider's network status, what is met and left, and the cost share by service. */
  async function member(ctx, id, q = {}) {
    const side = staff(ctx); const m = strip(await get(ctx, 'InsMember', id)); const plan = strip(await get(ctx, 'InsPlan', m.plan)); const on = day(q.date || now(ctx)); const year = on.slice(0, 4);
    const acc = m.accumulators?.[year] || emptyAccumulators(); const pm = await planMap(ctx); const ord = await orders(ctx); const prof = await plans.profile(ctx); const npi = String(q.npi || prof?.npi || '') || null; const b = plan.benefits || {};
    const tier = (bb) => { const copays = bb.copays || {}; return {
      deductible: bb.deductible ?? 0, deductibleMet: money(Math.min(acc.deductibleMet, bb.deductible ?? 0)), deductibleLeft: money(Math.max(0, (bb.deductible ?? 0) - acc.deductibleMet)),
      oopMax: bb.oopMax ?? null, oopMet: bb.oopMax == null ? money(acc.outOfPocket) : money(Math.min(acc.outOfPocket, bb.oopMax)), oopLeft: bb.oopMax == null ? null : money(Math.max(0, bb.oopMax - acc.outOfPocket)),
      coinsurance: bb.coinsurance ?? 0,
      services: [...SERVICES, ...Object.keys(copays).filter((k) => !SERVICES.some(([s]) => s === k)).map((k) => [k, k.replace(/^./, (x) => x.toUpperCase()), 'Special services'])].map(([key, label, category]) => { const cp = copays[key]; return { key, label, category, copay: cp ?? null, deductibleApplies: cp == null && (bb.deductible ?? 0) > 0, deductibleMet: acc.deductibleMet >= (bb.deductible ?? 0), memberCoinsurance: cp == null ? bb.coinsurance ?? 0 : null }; }) }; };
    const authRows = side === 'hospital' ? (await list(ctx, 'InsAuth', (a) => a.memberId === id)).map(strip).map((a) => ({ id: a.id, status: a.status, serviceDate: a.serviceDate, services: a.services })) : (await list(ctx, 'InsCase', (k) => k.memberId === id)).map(strip).map((k) => ({ id: k.id, status: k.decision?.decision || k.status, serviceDate: k.serviceDate, services: k.services }));
    const others = (await list(ctx, 'InsMember', (x) => x.patientNumber === m.patientNumber)).map(strip).sort((x, y) => (ord.get(x.id) || 9) - (ord.get(y.id) || 9));
    return { date: on, year, member: { id: m.id, patientNumber: m.patientNumber, birthDate: day(m.birthDate), gender: m.gender ?? null, status: m.status }, policy: policyRow(m, plan, on, ord.get(m.id)), policies: others.map((x) => policyRow(x, pm.get(x.plan), on, ord.get(x.id))),
      plan: { id: plan.id, name: plan.name, insurer: plan.insurer, type: plan.type, typeLabel: PLAN_TYPES[plan.type]?.label ?? plan.type, year: plan.year, filing: plan.filing, benefitsFrom: plan.benefitsFrom, timelyFilingDays: plan.timelyFilingDays ?? null, referralRequired: Boolean(plan.referralRequired), authRequired: plan.authRequired || [], decisionTimes: { standard: span(plan.deadlines?.standardMs), expedited: span(plan.deadlines?.expeditedMs), claim: span(plan.deadlines?.claimMs) }, deadlinesSource: plan.deadlinesSource ?? null, appeals: plan.appeals || [] },
      provider: npi ? { npi, kind: prof?.npi === npi ? prof.kind : null, state: ref.npi(npi)?.state ?? null, inNetwork: inNetwork(plan, npi) } : null,
      inNetwork: tier(b), outOfNetwork: b.outOfNetwork ? tier({ ...b, ...b.outOfNetwork }) : null, authorizations: authRows.sort((x, y) => String(y.serviceDate).localeCompare(String(x.serviceDate))) };
  }

  const line = (s, r) => ({ code: s.code, modifiers: s.modifiers || [], units: s.units ?? 1, from: r.from || r.serviceDate, to: r.to || null, decision: r.status, decidedAt: r.decidedAt || null, reason: r.reason || null });
  const fromAuth = (a) => { const r = { id: a.id, memberId: a.memberId, patientNumber: a.patientNumber, plan: a.planName, kind: a.kind, kindLabel: KINDS[a.kind] || a.kind, urgency: a.urgency, setting: a.setting, place: PLACES[a.setting] || a.setting, serviceDate: a.serviceDate, status: a.status, at: a.submittedAt, decidedAt: a.decidedAt || null, authNumber: a.authNumber || null, from: a.from || null, to: a.to || null, unitsApproved: a.units ?? null, unitsUsed: a.unitsUsed || 0, reason: a.decisionNote || (a.unmet || []).map((u) => u.text).join('; ') || null, infoNeeded: a.infoNeeded || [], diagnoses: a.diagnoses || [], admission: a.admission || null, deadline: a.deadline || null, attachments: (a.sent?.documents || []).map((d) => d.title), history: a.history || [], requester: a.requester || null }; return { ...r, lines: (a.services || []).map((s) => line(s, r)) }; };
  const fromCase = (k) => { const d = k.decision || {}; const r = { id: k.id, memberId: k.memberId, patientNumber: k.patientNumber, plan: k.planName, kind: k.kind, kindLabel: KINDS[k.kind] || k.kind, urgency: k.urgency, setting: k.setting, place: PLACES[k.setting] || k.setting, serviceDate: k.serviceDate, status: d.decision || k.status, at: k.receivedAt, decidedAt: d.at || null, authNumber: d.authNumber || null, from: d.from || null, to: d.to || null, unitsApproved: d.units ?? null, unitsUsed: null, reason: d.reason || (d.unmet || []).map((u) => u.text).join('; ') || null, infoNeeded: d.decision === 'info-requested' ? d.items || [] : [], diagnoses: k.diagnoses || [], admission: k.admission || null, deadline: k.deadline || null, attachments: (k.documents || []).map((x) => x.title), history: k.history || [], requester: k.requester || null }; return { ...r, lines: (k.services || []).map((s) => line(s, r)) }; };
  const authRecords = async (ctx) => (staff(ctx) === 'insurer' ? (await list(ctx, 'InsCase')).map(strip).map(fromCase) : (await list(ctx, 'InsAuth')).map(strip).map(fromAuth));
  const STATUS_SETS = { open: ['submitted', 'pended', 'received', 'in-review', 'with-medical-director'] };

  /** Authorization status search: by tracking number, status, member, how far back, or the date of service. At least one is needed. */
  async function authSearch(ctx, q = {}) {
    const tracking = String(q.tracking || '').trim().toUpperCase(); const member = String(q.member || '').trim(); const status = String(q.status || '').trim(); const days = Number(q.days) || 0; const date = q.date ? day(q.date) : '';
    if (!tracking && !member && !status && !days && !date) throw new HttpError(422, 'Enter at least one thing to search by');
    const since = days ? new Date(Date.parse(now(ctx)) - days * 864e5).toISOString() : null; const want = STATUS_SETS[status] || (status ? [status] : null);
    return (await authRecords(ctx)).filter((r) => (!tracking || r.id.toUpperCase() === tracking || String(r.authNumber || '').toUpperCase() === tracking) && (!member || r.memberId === member || bare(r.patientNumber) === bare(member)) && (!want || want.includes(r.status)) && (!since || String(r.at) >= since) && (!date || r.serviceDate === date))
      .map((r) => ({ id: r.id, memberId: r.memberId, patientNumber: r.patientNumber, plan: r.plan, kindLabel: r.kindLabel, urgency: r.urgency, serviceDate: r.serviceDate, status: r.status, at: r.at, authNumber: r.authNumber, codes: r.lines.map((l) => l.code), admission: r.admission, timeLeftMs: STATUS_SETS.open.includes(r.status) ? leftMs(ctx, r.deadline) : null })).sort((x, y) => String(y.at).localeCompare(String(x.at)));
  }
  async function authView(ctx, id) { const r = (await authRecords(ctx)).find((x) => x.id === String(id).toUpperCase() || x.id === id); if (!r) throw new HttpError(404, 'No authorization with that tracking number'); return { ...r, side: sideOf(ctx), timeLeftMs: STATUS_SETS.open.includes(r.status) ? leftMs(ctx, r.deadline) : null }; }

  /** For the request form: the provider office types a member ID and the form fills in the patient number and date of birth. */
  async function recipient(ctx, memberId) {
    if (!['hospital', 'any'].includes(staff(ctx))) throw new HttpError(403, 'Requests are created by the provider office');
    const cov = (await list(ctx, 'InsCoverage', (x) => x.memberId === String(memberId) && x.status === 'active')).map(strip)[0]; if (!cov) throw new HttpError(404, 'No active member with that ID');
    const m = strip(await get(ctx, 'InsMember', cov.memberId)); const plan = strip(await get(ctx, 'InsPlan', m.plan));
    return { patient: cov.patient, memberId: m.id, patientNumber: m.patientNumber, birthDate: day(m.birthDate), plan: plan.name, planType: PLAN_TYPES[plan.type]?.label ?? plan.type };
  }
  return { home, search, member, authSearch, authView, recipient };
}
