// Insurance agent tools. Everything reads/writes through the platform's own APIs (h.api / h.fhir) on the caller's branch.
// Never decides coverage: tools compute, cite source records, and mark "not documented" explicitly.
const MS_H = 3600e3;
const r2 = (n) => Math.round(n * 100) / 100;

/** Accept a patient number ("N931701", "Patient N931701") or a FHIR id; return { id, patientNumber }. */
async function resolvePatient(h, p) {
  const s = String(p || '').trim().replace(/^Patient\s+/i, '');
  if (!s) throw new Error('Give patient (patient number like N931701 or FHIR id)');
  if (/^[0-9a-f-]{36}$/i.test(s)) return { id: s, patientNumber: null };
  const b = await h.fhir(`Patient?identifier=${encodeURIComponent(s)}`);
  const pt = b.entry?.[0]?.resource; if (!pt) throw new Error(`No patient with identifier ${s}`);
  return { id: pt.id, patientNumber: s, birthDate: pt.birthDate, gender: pt.gender };
}
const obsRow = (o) => ({ id: o.id, code: o.code?.coding?.[0]?.code ?? null, name: o.code?.text || o.code?.coding?.[0]?.display || null, value: o.valueQuantity?.value ?? o.valueString ?? null, unit: o.valueQuantity?.unit ?? null, date: o.effectiveDateTime || o.issued || null });
async function allPages(h, q, max = 3000) {
  const out = []; let b = await h.fhir(q);
  for (;;) { for (const e of b.entry || []) out.push(e.resource); const next = (b.link || []).find((l) => l.relation === 'next')?.url; if (!next || out.length >= max) break; b = await h.api(next.replace(/^https?:\/\/[^/]+/, '')); }
  return out;
}
async function labs(h, pid, codes, names = []) {
  let rows = [];
  try { rows = (await allPages(h, `Observation?patient=${pid}&code=${codes.join(',')}&_count=500`)).map(obsRow); } catch { rows = []; }
  if (!rows.length && names.length) { // fall back: read all labs and match by name
    const all = (await allPages(h, `Observation?patient=${pid}&_count=1000`)).map(obsRow);
    rows = all.filter((r) => codes.includes(String(r.code)) || names.some((n) => String(r.name || '').toLowerCase().includes(n)));
  }
  return rows.filter((r) => typeof r.value === 'number').sort((a, b) => String(b.date).localeCompare(String(a.date)));
}
const LAB_ALIASES = { 51222: ['hemoglobin', 'haemoglobin'], 50924: ['ferritin'], 50952: ['iron'], 50998: ['transferrin', 'tibc', 'iron binding'] };

const _rawTools = [
  {
    name: 'insurance_member_summary',
    description: 'One call for a patient\'s insurance picture: resolves a patient number (N931701) to the FHIR id; returns coverage in COB order with plan type, benefits (deductible, coinsurance, copays by service, OOP max), accumulators met this year, plan decision/appeal deadlines (in days and hours), every authorization (status, deadline, denial reasons), appeals and estimates. Removes: id lookup + 4 screens. Example: {"patient":"N931639"}',
    inputSchema: { type: 'object', properties: { patient: { type: 'string' } }, required: ['patient'] },
    run: async (a, h) => {
      const p = await resolvePatient(h, a.patient);
      const cov = await h.api(`/api/ins/coverage/${p.id}`);
      const plans = await h.api('/api/ins/plans').catch(() => []);
      const auths = await h.api(`/api/ins/auth?patient=${p.id}`).catch((e) => ({ error: e.message }));
      const appeals = await h.api(`/api/ins/appeals?patient=${p.id}`).catch(() => []);
      const days = (ms) => (ms == null ? null : r2(ms / 864e5));
      const coverage = (cov.card?.coverage || []).map((c) => { const pl = plans.find?.((x) => x.id === c.plan) || {}; return { order: c.order, plan: c.plan, planName: c.planName, type: c.type, memberId: c.memberId, benefits: c.benefits, accumulators: c.accumulators, authRequiredCodes: pl.authRequired, deadlinesDays: Object.fromEntries(Object.entries(pl.deadlines || {}).map(([k, v]) => [k.replace(/Ms$/, ''), days(v)])), deadlinesSource: pl.deadlinesSource, appealLevels: pl.appeals }; });
      return { patient: p, coverage, authorizations: auths, appeals, note: 'Accumulators are as of the platform clock. Selfpay = no coverage rows.' };
    },
  },
  {
    name: 'insurance_policy_check',
    description: 'Check a coverage policy\'s criteria against the live chart BEFORE submitting a prior auth. Given patient + service code(s) (HCPCS/CPT/RxNorm) and an as-of date, finds the plan\'s policy, then for every criterion returns met | not-met | not-documented with the exact value, unit, date and source Observation/Condition id; computes transferrin saturation = iron/TIBC*100 from the same draw (shows the arithmetic); applies "within N days" windows relative to asOf; lists observation ids to attach when submitting. Never submits. Example: {"patient":"N931701","codes":["J0885"],"asOf":"2148-01-27"}',
    inputSchema: { type: 'object', properties: { patient: { type: 'string' }, codes: { type: 'array', items: { type: 'string' } }, asOf: { type: 'string', description: 'YYYY-MM-DD treated as today for look-back windows' }, windowDays: { type: 'number', description: 'default look-back for value criteria without a stated window (default: none)' } }, required: ['patient', 'codes'] },
    run: async (a, h) => {
      const p = await resolvePatient(h, a.patient); const asOf = a.asOf || new Date().toISOString().slice(0, 10);
      const need = await h.api('/api/ins/auth/need', { method: 'POST', body: { patient: p.id, services: a.codes.map((code) => ({ code })) } });
      if (!need.policy) return { patient: p, authNeeded: need.needed, need, policy: null, note: 'No policy found for these codes on this plan.' };
      const pol = await h.api(`/api/ins/policies/${encodeURIComponent(need.policy.id.replace(/--v\d+$/, ''))}`).catch(() => null);
      const crit = pol?.criteria || need.policy.criteria.map((c) => ({ ...c, evidence: { kind: c.kind } }));
      const end = Date.parse(`${asOf}T23:59:59Z`);
      const conds = (await allPages(h, `Condition?patient=${p.id}&_count=500`).catch(() => [])).map((c) => ({ id: c.id, codes: (c.code?.coding || []).map((x) => String(x.code || '').replace('.', '').toUpperCase()), text: c.code?.text || c.code?.coding?.[0]?.display, date: c.recordedDate || c.onsetDateTime || null }));
      const results = []; const attach = new Set();
      let ferritinDraw = null;
      for (const c of crit) {
        const e = c.evidence || {}; const win = (String(c.text).match(/within the last (\d+) days/i) || [])[1] ?? a.windowDays;
        const from = win ? end - Number(win) * 864e5 : -Infinity;
        if (e.kind === 'diagnosis') {
          const hit = conds.find((x) => x.codes.some((cd) => (e.codes || []).some((pre) => cd.startsWith(String(pre).replace('.', '').toUpperCase()))));
          results.push({ id: c.id, text: c.text, status: hit ? 'met' : 'not-documented', value: hit ? `${hit.codes[0]} ${hit.text || ''}`.trim() : null, date: hit?.date || null, source: hit ? `Condition/${hit.id}` : null, note: hit ? undefined : 'No matching diagnosis in Condition list; check notes/encounter diagnoses before calling it absent.' });
        } else if (e.kind === 'value') {
          const rows = (await labs(h, p.id, [e.code], LAB_ALIASES[e.code] || [])).filter((r) => { const t = Date.parse(r.date); return t <= end && t >= from; });
          const v = rows[0];
          if (!v) { results.push({ id: c.id, text: c.text, status: 'not-documented', value: null, window: win ? `${win} days before ${asOf}` : `on or before ${asOf}` }); continue; }
          const ok = { '<': v.value < e.threshold, '<=': v.value <= e.threshold, '>': v.value > e.threshold, '>=': v.value >= e.threshold }[e.op];
          attach.add(v.id); if (String(e.code) === '50924') ferritinDraw = v;
          results.push({ id: c.id, text: c.text, status: ok ? 'met' : 'not-met', value: v.value, unit: v.unit, date: v.date, source: `Observation/${v.id}`, rule: `${v.value} ${e.op} ${e.threshold}`, window: win ? `${win} days before ${asOf}` : `latest on or before ${asOf}`, olderValues: rows.slice(1, 4) });
        } else if (/transferrin saturation|tsat/i.test(c.text) || c.id === 'tsat') {
          const iron = (await labs(h, p.id, ['50952'], ['iron'])).filter((r) => !/binding|ferritin|transferrin/i.test(r.name || '') && Date.parse(r.date) <= end);
          const tibc = (await labs(h, p.id, ['50998'], ['iron binding', 'tibc'])).filter((r) => Date.parse(r.date) <= end);
          const sameDraw = (d) => iron.find((i) => tibc.some((t) => t.date === i.date) && (!d || i.date === d));
          const i = (ferritinDraw && sameDraw(ferritinDraw.date)) || sameDraw(null);
          if (!i) { results.push({ id: c.id, text: c.text, status: 'not-documented', value: null, note: 'No serum iron + TIBC pair from the same draw on or before asOf', ironFound: iron.slice(0, 3), tibcFound: tibc.slice(0, 3) }); continue; }
          const t = tibc.find((x) => x.date === i.date); const ts = r2((i.value / t.value) * 100); attach.add(i.id); attach.add(t.id);
          const th = Number((String(c.text).match(/at least (\d+)/) || [])[1] || 20);
          results.push({ id: c.id, text: c.text, status: ts >= th ? 'met' : 'not-met', value: ts, unit: '%', date: i.date, calculation: `${i.value} ${i.unit} / ${t.value} ${t.unit} x 100 = ${ts}%`, sameDrawAsFerritin: ferritinDraw ? ferritinDraw.date === i.date : null, source: [`Observation/${i.id}`, `Observation/${t.id}`], rule: `${ts} >= ${th}` });
        } else if (/hypertension|blood pressure/i.test(c.text) || c.id === 'bp') {
          const bps = (await allPages(h, `Observation?patient=${p.id}&code=85354-9,8480-6,8462-4,220050,220179,220181&_count=500`).catch(() => [])).map((o) => ({ id: o.id, name: o.code?.text || o.code?.coding?.[0]?.display, date: o.effectiveDateTime, sys: o.component?.find((x) => /8480|systolic/i.test(JSON.stringify(x.code)))?.valueQuantity?.value ?? (/systolic/i.test(o.code?.text || '') ? o.valueQuantity?.value : null), dia: o.component?.find((x) => /8462|diastolic/i.test(JSON.stringify(x.code)))?.valueQuantity?.value ?? (/diastolic/i.test(o.code?.text || '') ? o.valueQuantity?.value : null) })).filter((x) => Date.parse(x.date) <= end).sort((x, y) => String(y.date).localeCompare(String(x.date)));
          const htnDx = conds.filter((x) => x.codes.some((cd) => /^I1[0-6]/.test(cd)));
          const latest = bps[0];
          const uncontrolled = latest && ((latest.sys ?? 0) >= 180 || (latest.dia ?? 0) >= 110);
          results.push({ id: c.id, text: c.text, status: !latest && !htnDx.length ? 'not-documented' : uncontrolled ? 'not-met' : 'met', value: latest ? `${latest.sys ?? '?'}/${latest.dia ?? '?'} mmHg` : null, date: latest?.date || null, source: latest ? `Observation/${latest.id}` : null, hypertensionDiagnoses: htnDx, recentBP: bps.slice(0, 5), note: 'Judgement criterion: "uncontrolled" flagged here at >=180 systolic or >=110 diastolic (hypertensive urgency); a clinician must confirm. Absence of BP readings is "not documented", not "controlled".' });
        } else {
          results.push({ id: c.id, text: c.text, status: 'needs-judgement', value: null, note: 'A person must answer this from the record.' });
        }
      }
      const allMet = results.every((r) => r.status === 'met');
      return { patient: p, asOf, plan: need.planName, authNeeded: need.needed, policy: { id: need.policy.id, version: need.policy.version, title: need.policy.title, source: pol?.source }, criteria: results, allMet, unmetOrMissing: results.filter((r) => r.status !== 'met').map((r) => `${r.id}: ${r.status}`), attachObservations: [...attach], nextStep: allMet && need.needed ? 'POST /api/ins/auth via insurance desk (or insurance_submit_auth) with observations = attachObservations' : 'Do not submit; report the unmet/missing criteria.' };
    },
  },
  {
    name: 'insurance_submit_auth',
    description: 'Submit a prior authorization through the platform\'s own write path (same as the EHR insurance desk; audited; on your branch). Attach result Observation ids and note DocumentReference ids so the insurer receives them. Example: {"patient":"N931701","codes":["J0885"],"diagnoses":["N18.4"],"observations":["obs-id"],"statement":"..."}',
    inputSchema: { type: 'object', properties: { patient: { type: 'string' }, codes: { type: 'array', items: { type: 'string' } }, diagnoses: { type: 'array', items: { type: 'string' } }, observations: { type: 'array', items: { type: 'string' } }, documents: { type: 'array', items: { type: 'string' } }, statement: { type: 'string' }, urgency: { type: 'string', enum: ['standard', 'expedited'] }, serviceDate: { type: 'string' }, setting: { type: 'string' } }, required: ['patient', 'codes'] },
    run: async (a, h) => {
      const p = await resolvePatient(h, a.patient);
      const r = await h.api('/api/ins/auth', { method: 'POST', body: { patient: p.id, services: a.codes.map((code) => ({ code })), diagnoses: a.diagnoses || [], observations: a.observations || [], documents: a.documents || [], statement: a.statement || '', urgency: a.urgency || 'standard', ...(a.serviceDate ? { serviceDate: a.serviceDate } : {}), ...(a.setting ? { setting: a.setting } : {}) } });
      return { auth_id: r.id, status: r.status, deadline: r.deadline, sent: r.sent, planName: r.planName, branch: h.branch };
    },
  },
  {
    name: 'insurance_estimate',
    description: 'Good-faith estimate calculator over the live member record: reads coverage in COB order, benefits and accumulators, then computes primary (copay if the service has one, else remaining deductible then coinsurance, capped by OOP max room), secondary (lesser of remaining member cost-share and secondary allowed - primary paid), and patient owes (0 remainder if any Medicaid coverage). Shows every step. Optionally runs the 270/271 eligibility check first. Example: {"patient":"N931639","allowed":{"primary":412,"secondary":230},"service":"imaging","runEligibility":true}',
    inputSchema: { type: 'object', properties: { patient: { type: 'string' }, allowed: { type: 'object', properties: { primary: { type: 'number' }, secondary: { type: 'number' } } }, service: { type: 'string', description: 'copay key (e.g. office-visit, emergency); omit if the service has no copay' }, code: { type: 'string' }, runEligibility: { type: 'boolean' } }, required: ['patient', 'allowed'] },
    run: async (a, h) => {
      const p = await resolvePatient(h, a.patient); let eligibility = null;
      if (a.runEligibility) eligibility = await h.api('/api/ins/eligibility', { method: 'POST', body: { patient: p.id, ...(a.code ? { services: [{ code: a.code }] } : {}) } }).catch((e) => ({ error: e.message }));
      const cov = (await h.api(`/api/ins/coverage/${p.id}`)).card?.coverage || [];
      const steps = []; const prim = cov[0]; const sec = cov[1];
      if (!prim || prim.type === 'self-pay') return { patient: p, selfPay: true, patient_owes: a.allowed.primary, steps: ['Self-pay: patient owes the full amount'], eligibility };
      const b = prim.benefits || {}; const acc = prim.accumulators || {};
      const room = Math.max(0, (b.oopMax ?? Infinity) - (acc.outOfPocket || 0)); const A = Number(a.allowed.primary);
      let copay = 0, ded = 0, coins = 0; const cp = a.service ? b.copays?.[a.service] : undefined;
      if (cp != null) { copay = Math.min(cp, A, room); steps.push(`Primary copay for ${a.service}: min(${cp}, ${A}, OOP room ${room}) = ${copay}`); }
      else { const dedLeft = Math.max(0, (b.deductible || 0) - (acc.deductibleMet || 0)); ded = Math.min(dedLeft, A, room); coins = Math.min(r2((A - ded) * (b.coinsurance || 0)), room - ded); steps.push(`Primary: deductible left ${b.deductible} - ${acc.deductibleMet || 0} = ${dedLeft}; applied ${ded}`, `Coinsurance ${(b.coinsurance || 0) * 100}% x (${A} - ${ded}) = ${r2((A - ded) * (b.coinsurance || 0))}, capped by OOP room ${room} - ${ded} -> ${coins}`); }
      const memberCost = r2(copay + ded + coins); const primaryPays = r2(A - memberCost); steps.push(`Primary pays ${A} - ${memberCost} = ${primaryPays}`);
      let secondaryPays = null; let owes = memberCost;
      if (sec && sec.type !== 'self-pay') { const sa = Number(a.allowed.secondary ?? A); secondaryPays = r2(Math.max(0, Math.min(memberCost, sa - primaryPays))); owes = r2(memberCost - secondaryPays); steps.push(`Secondary (${sec.planName}): min(member cost ${memberCost}, ${sa} - ${primaryPays} = ${r2(sa - primaryPays)}) = ${secondaryPays}`); }
      const medicaid = cov.some((c) => c.type === 'medicaid'); if (medicaid && owes > 0) { steps.push(`Medicaid member: remainder ${owes} is not billed -> 0`); owes = 0; }
      steps.push(`Patient owes ${owes}`);
      return { patient: p, primary: { plan: prim.planName, type: prim.type, benefits: b, accumulators: acc }, secondary: sec ? { plan: sec.planName, type: sec.type } : null, primary_pays: primaryPays, secondary_pays: secondaryPays, patient_owes: owes, breakdown: { copay, deductible: ded, coinsurance: coins }, steps, eligibility };
    },
  },
  {
    name: 'insurance_payer_deadlines',
    description: 'Insurer UM triage as of a given instant: over the payer prior-auth queue (all statuses), keeps requests received in [from,to], drops decided ones, recomputes each deadline from receivedAt + the plan type\'s standard/expedited window (shown with source), and returns overdue, due within N hours, and the decide order (earliest deadline first). Example: {"asOf":"2026-12-01T12:00:00Z","from":"2026-11-14","to":"2026-12-01","withinHours":24}',
    inputSchema: { type: 'object', properties: { asOf: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, withinHours: { type: 'number' }, queue: { type: 'string', description: 'prior-auth (default) | concurrent | post-acute | all' } }, required: ['asOf'] },
    run: async (a, h) => {
      const role = /payer|insurer|um-/.test(h.role) ? h.role : 'payer-medical-director';
      const qs = a.queue === 'all' ? 'all=1' : `all=1&queue=${a.queue || 'prior-auth'}`;
      const rows = await h.api(`/api/ins/payer/queue?${qs}`, { role }); const plans = await h.api('/api/ins/meta', { role }).catch(() => ({}));
      const T = Date.parse(a.asOf); const within = (a.withinHours ?? 24) * MS_H;
      const lo = a.from ? Date.parse(a.from.length === 10 ? `${a.from}T00:00:00Z` : a.from) : -Infinity; const hi = a.to ? Date.parse(a.to.length === 10 ? `${a.to}T23:59:59.999Z` : a.to) : Infinity;
      const DECIDED = ['approved', 'denied', 'partially-approved', 'no-auth-needed', 'withdrawn', 'cancelled', 'voided'];
      const items = rows.filter((k) => { const t = Date.parse(k.receivedAt); return t >= lo && t <= hi; }).map((k) => {
        const pt = plans.planTypes?.[k.planType]; const ms = k.urgency === 'expedited' ? pt?.deadlines?.expeditedMs : pt?.deadlines?.standardMs;
        const dl = ms ? new Date(Date.parse(k.receivedAt) + ms).toISOString() : k.deadline;
        return { id: k.id, status: k.status, planType: k.planType, urgency: k.urgency, receivedAt: k.receivedAt, deadline: dl, storedDeadline: k.deadline, deadlineRule: `${k.urgency} ${pt?.label || k.planType}: ${ms ? ms / MS_H + ' h' : 'stored'}`, hoursLeft: r2((Date.parse(dl) - T) / MS_H), services: k.services?.map((s) => s.code) };
      });
      const open = items.filter((k) => !DECIDED.includes(k.status)).sort((x, y) => x.deadline.localeCompare(y.deadline));
      return { asOf: new Date(T).toISOString(), window: { from: a.from || null, to: a.to || null }, overdue: open.filter((k) => Date.parse(k.deadline) < T).map((k) => k.id), due_within: open.filter((k) => { const d = Date.parse(k.deadline); return d >= T && d <= T + within; }).map((k) => k.id), decide_order: open.map((k) => k.id), open, excludedDecided: items.filter((k) => DECIDED.includes(k.status)).map((k) => ({ id: k.id, status: k.status })), note: 'Decided statuses excluded: ' + DECIDED.join(', ') + '. Deadlines recomputed from plan-type rules; storedDeadline shown for comparison.' };
    },
  },
  {
    name: 'insurance_encounter_timeline',
    description: 'For appeals/denials: lists a patient\'s encounters (class, ED vs inpatient, start/end, admit source) and their auths/claims, and flags whether an inpatient stay began through the ED (ED arrival time, admission time, gap). Also returns the plan type, the appeal filing window from the denial date and the federal emergency-services rule for that plan type. Example: {"patient":"N931652","date":"2156-05-11"}',
    inputSchema: { type: 'object', properties: { patient: { type: 'string' }, date: { type: 'string', description: 'admission date of interest (YYYY-MM-DD)' } }, required: ['patient'] },
    run: async (a, h) => {
      const p = await resolvePatient(h, a.patient);
      const encs = (await allPages(h, `Encounter?patient=${p.id}&_count=500`)).map((e) => ({ id: e.id, class: e.class?.code || e.class?.[0]?.coding?.[0]?.code, type: e.type?.[0]?.text || e.type?.[0]?.coding?.[0]?.display, start: e.period?.start, end: e.period?.end, admitSource: e.hospitalization?.admitSource?.text || e.hospitalization?.admitSource?.coding?.[0]?.code || null, partOf: e.partOf?.reference || null, locations: (e.location || []).map((l) => ({ name: l.location?.display, start: l.period?.start })) })).sort((x, y) => String(x.start).localeCompare(String(y.start)));
      const isED = (e) => /EMER|ED|emergency/i.test(`${e.class} ${e.type} ${e.locations.map((l) => l.name).join(' ')}`);
      const target = a.date ? encs.filter((e) => String(e.start).startsWith(a.date) || (e.start <= `${a.date}T23:59` && (!e.end || e.end >= a.date))) : encs;
      const inpatient = target.find((e) => /IMP|inpatient|ACUTE/i.test(`${e.class} ${e.type}`)) || target[0];
      const ed = inpatient && encs.filter((e) => e !== inpatient && isED(e) && Date.parse(e.start) <= Date.parse(inpatient.start) && Date.parse(inpatient.start) - Date.parse(e.start) < 48 * MS_H).pop();
      const edLoc = inpatient?.locations.find((l) => /emerg/i.test(l.name || ''));
      const cov = await h.api(`/api/ins/coverage/${p.id}`).catch(() => ({})); const meta = await h.api('/api/ins/meta').catch(() => ({}));
      const auths = await h.api(`/api/ins/auth?patient=${p.id}`).catch(() => []);
      const types = (cov.card?.coverage || []).map((c) => ({ plan: c.planName, type: c.type, appealFileDays: meta.planTypes?.[c.type]?.deadlines?.appealFileMs / 864e5, rulesSource: meta.planTypes?.[c.type]?.source }));
      const RULES = { 'medicare-advantage': '42 CFR 422.113(b)(2)(ii): MA organizations may not require prior authorization for emergency services', medicaid: '42 CFR 438.114(d)(1)(ii): MCOs may not require prior authorization for emergency services', 'commercial-employer': '29 CFR 2590.715-2719A / 45 CFR 147.138(b) (No Surprises Act, PHS Act 2799A-1): no prior authorization for emergency services', 'commercial-marketplace': '45 CFR 147.138(b) (PHS Act 2799A-1): no prior authorization for emergency services', medicare: '42 CFR 489.24 (EMTALA); Traditional Medicare has no prior authorization for emergency services' };
      return { patient: p, encounters: encs, admission: inpatient || null, edVisit: ed || null, ed_arrival: ed ? [ed.start, ...ed.locations.map((l) => l.start)].filter(Boolean).sort((x, y) => Date.parse(x) - Date.parse(y))[0] : edLoc?.start || (inpatient && /emerg/i.test(inpatient.admitSource || '') ? 'admitSource says emergency; arrival time not documented' : null), admitted: inpatient?.start || null, edArrivalNote: 'ED arrival = earliest of the ED encounter start and its first location (triage) time; compare with admitted.', cameThroughED: Boolean(ed || edLoc || /emerg|7|ED/i.test(inpatient?.admitSource || '')), coverage: types, emergencyRuleByPlanType: Object.fromEntries(types.map((t) => [t.type, RULES[t.type] || 'check plan'])), authorizations: auths, note: 'Verify encounter evidence before citing. The appeal must be filed within appealFileDays of the decision; hospital appeals need a physician-signed appeal letter (POST /api/ins/letters then /letters/{id}/sign).' };
    },
  },
];


const _KEEP_MAP = {"insurance_member_summary": "insurance_member_summary", "insurance_encounter_timeline": "insurance_encounter_timeline"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
