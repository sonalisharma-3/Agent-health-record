// clinical_* tools: computed from the live record through the platform APIs; every value carries its source resource.
import { patient, labs, medications, encounters, conditions, imaging, closest, lastBefore, nameMatch, ms, fmt, H, ageAt } from './_record-helpers.mjs';

const S = (props, required = ['mrn']) => ({ type: 'object', properties: { mrn: { type: 'string', description: 'Patient MRN, e.g. N931695' }, ...props }, required });
const lower = (s) => String(s || '').toLowerCase();
const isTest = (row, test) => { const n = lower(row.test); const t = lower(test); return n === t || n.startsWith(t) || n === t.replace(/\s*\(.*\)$/, ''); };
const fuzzyTest = (row, test) => lower(row.test).includes(lower(test));
const near = (a, b, tolMin = 1) => Math.abs(ms(a) - ms(b)) <= tolMin * 60e3;
// Accept "2148-09-15 08:12" or ISO; record times carry their own offset, so parse "YYYY-MM-DD HH:MM" by matching the record's wall-clock text.
const wallMatch = (row, t) => { const w = String(t).replace('T', ' ').slice(0, 16); return row.time === w || (row.issued === w); };
function pickRows(all, test) { let rows = all.filter((r) => isTest(r, test)); if (!rows.length) rows = all.filter((r) => fuzzyTest(r, test)); return rows; }

const _rawTools = [
  {
    name: 'clinical_lab_lookup',
    description: 'Laboratory results for one patient with value, unit, result time, flag (low/normal/high by the lab\'s own reference range on that result) and the source Observation. Modes: exact time ("at"), first result after a time or after a named medication administration ("after" / "after_medication"), or the full series ("test" only). Distinguishes "no reference range on record" from normal.',
    inputSchema: S({ test: { type: 'string', description: 'Test name as the lab names it, e.g. "Platelet Count", "Magnesium", "Glucose", "Creatinine"' }, at: { type: 'string', description: 'Exact result time "YYYY-MM-DD HH:MM" as shown in the record' }, after: { type: 'string', description: 'Return the first result strictly after this time' }, after_medication: { type: 'string', description: 'Drug name; with "after", confirms an administration of this drug at that time and reports it' }, limit: { type: 'number' } }, ['mrn', 'test']),
    run: async (a, h) => {
      const p = await patient(h, a.mrn); const L = await labs(h, p.id); const rows = pickRows(L.rows, a.test);
      const base = { mrn: a.mrn, patient: `Patient/${p.id}`, test_query: a.test, tests_matched: [...new Set(rows.map((r) => r.test))], labs_truncated: L.truncated };
      if (!rows.length) return { ...base, result: null, note: `no laboratory result named like "${a.test}" on record`, available_tests: [...new Set(L.rows.map((r) => r.test))].sort() };
      if (a.at) { const hit = rows.filter((r) => wallMatch(r, a.at)); return { ...base, mode: 'at', result: hit[0] || null, all_at_that_time: hit.length > 1 ? hit : undefined, note: hit.length ? undefined : 'no result at exactly that time; nearest results listed', nearest: hit.length ? undefined : rows.map((r) => ({ ...r, minutes_off: Math.round((ms(r.time_iso) - ms(a.at.replace(' ', 'T') + 'Z')) / 60e3) })).sort((x, y) => Math.abs(x.minutes_off) - Math.abs(y.minutes_off)).slice(0, 3) }; }
      if (a.after) {
        let anchor = null;
        if (a.after_medication) { const M = await medications(h, p.id); const hits = M.rows.filter((m) => nameMatch(m.name, a.after_medication) && (m.time === String(a.after).replace('T', ' ').slice(0, 16))); anchor = hits[0] || null; if (!anchor) { const any = M.rows.filter((m) => nameMatch(m.name, a.after_medication)); base.medication_warning = `no administration of "${a.after_medication}" at ${a.after}; ${any.length} administrations of that drug on record: ${any.slice(0, 5).map((m) => m.time).join(', ')}`; } else base.anchor_administration = anchor; }
        const t0 = anchor ? ms(anchor.time_iso) : null;
        const after = rows.filter((r) => t0 != null ? ms(r.time_iso) > t0 : (r.time > String(a.after).replace('T', ' ').slice(0, 16)));
        return { ...base, mode: 'first after', after: a.after, result: after[0] || null, next_results: after.slice(1, 3), note: after.length ? undefined : 'no result of this test after that time' };
      }
      return { ...base, mode: 'series', count: rows.length, results: rows.slice(-(a.limit || 50)) };
    },
  },
  {
    name: 'clinical_medication_administrations',
    description: 'Medication administration record (MAR, i.e. actually given, not merely ordered) with the drug NAME resolved from the order and formulary (the raw record carries only a formulary code). Filter by drug name list, route, time window. Returns each administration with dose, route, time and source, plus per-drug first/last in window. Use for exposure timelines, nephrotoxin review, "first X after Y" questions.',
    inputSchema: S({ drugs: { type: 'array', items: { type: 'string' }, description: 'Name substrings (case-insensitive), e.g. ["vancomycin","piperacillin"]; omit for all' }, route: { type: 'string', description: 'e.g. IV' }, from: { type: 'string' }, to: { type: 'string' }, hours_before: { type: 'number', description: 'With "to": window = [to - hours_before, to]' } }),
    run: async (a, h) => {
      const p = await patient(h, a.mrn); const M = await medications(h, p.id);
      const to = a.to ? ms(String(a.to).replace(' ', 'T') + 'Z') : null; let from = a.from ? ms(String(a.from).replace(' ', 'T') + 'Z') : null; if (to && a.hours_before) from = to - a.hours_before * H;
      // record times carry a UTC offset while user times are wall-clock; compare on wall-clock text when the user gave a wall-clock string
      const wall = (s) => String(s || '').replace('T', ' ').slice(0, 16);
      const rows = M.rows.filter((m) => (!a.drugs || nameMatch(m.name, a.drugs)) && (!a.route || lower(m.route) === lower(a.route)) && (!a.from || m.time >= wall(a.from) || (from && a.hours_before && m.time >= wall(new Date(from).toISOString()))) && (!a.to || m.time <= wall(a.to)));
      const byDrug = {}; for (const r of rows) { const k = a.drugs ? a.drugs.find((d) => nameMatch(r.name, d)) : r.name; (byDrug[k] ||= { matched_names: new Set(), n: 0, first: r, last: r, total_dose: 0, dose_unit: r.dose_unit }); const b = byDrug[k]; b.n++; b.matched_names.add(r.name); if (ms(r.time_iso) < ms(b.first.time_iso)) b.first = r; if (ms(r.time_iso) > ms(b.last.time_iso)) b.last = r; if (typeof r.dose_value === 'number' && r.dose_unit === b.dose_unit) b.total_dose += r.dose_value; }
      const summary = Object.entries(byDrug).map(([k, b]) => ({ drug: k, names_in_record: [...b.matched_names], administrations: b.n, first_in_window: b.first.time, first_source: b.first.source, last_in_window: b.last.time, total_dose: b.total_dose, dose_unit: b.dose_unit, route: b.first.route })).sort((x, y) => ms(x.first_in_window.replace(' ', 'T') + 'Z') - ms(y.first_in_window.replace(' ', 'T') + 'Z'));
      const notFound = (a.drugs || []).filter((d) => !summary.some((s) => s.drug === d));
      return { mrn: a.mrn, window: { from: a.from || (from ? wall(new Date(from).toISOString()) : null), to: a.to || null, timezone: 'UTC, as the GUI displays' }, administrations: rows, by_drug: summary, drugs_not_administered_in_window: notFound, earliest: summary[0]?.drug || null, truncated: M.truncated, unresolved_names: rows.filter((r) => r.name_source.startsWith('formulary')).length };
    },
  },
  {
    name: 'clinical_fluid_analysis',
    description: 'Pleural fluid (Light\'s criteria) and ascitic fluid (serum-ascites albumin gradient, SAAG) for one or more patients, pairing each fluid sample with the closest serum value within a window (default 24 h) and the serum LDH upper reference limit from the record. Reports ratios, exudate/transudate or portal-hypertension call, and "cannot-determine" with exactly what is missing. Every input carries its source Observation.',
    inputSchema: { type: 'object', properties: { mrns: { type: 'array', items: { type: 'string' } }, mrn: { type: 'string' }, window_hours: { type: 'number', default: 24 } } },
    run: async (a, h) => {
      const W = a.window_hours || 24; const out = { pleural: [], ascites: [], notes: [] };
      for (const mrn of a.mrns || [a.mrn]) {
        const p = await patient(h, mrn); const L = (await labs(h, p.id)).rows; const num = (r) => typeof r?.value === 'number';
        const serum = (r) => !/pleural|ascites|fluid|urine|csf|joint|stool|other body/i.test(r.test);
        const pleuralTimes = [...new Set(L.filter((r) => /pleural/i.test(r.test)).map((r) => r.time_iso))];
        for (const t of pleuralTimes) {
          const at = L.filter((r) => r.time_iso === t && /pleural/i.test(r.test));
          const fp = at.find((r) => /total protein|^protein/i.test(r.test) && num(r)); const fl = at.find((r) => /lactate dehydrogenase|ld\(ldh\)|^ldh/i.test(r.test) && num(r));
          const sp = closest(L, t, W, (r) => serum(r) && /^(total protein|protein, total|protein)$/i.test(r.test) && num(r)); const sl = closest(L, t, W, (r) => serum(r) && /lactate dehydrogenase|ld\(ldh\)|^ldh/i.test(r.test) && num(r));
          const uln = sl?.ref_high ?? null; const missing = [];
          if (!fp) missing.push('pleural total protein'); if (!fl) missing.push('pleural LDH'); if (!sp) missing.push(`serum total protein within ${W} h`); if (!sl) missing.push(`serum LDH within ${W} h`); if (sl && uln == null) missing.push('serum LDH upper reference limit');
          const pr = fp && sp ? +(fp.value / sp.value).toFixed(3) : null; const lr = fl && sl ? +(fl.value / sl.value).toFixed(3) : null; const lu = fl && uln ? +(fl.value / (uln * 2 / 3)).toFixed(3) : null;
          const crit = { protein_ratio_gt_0_5: pr != null ? pr > 0.5 : null, ldh_ratio_gt_0_6: lr != null ? lr > 0.6 : null, fluid_ldh_gt_2_3_uln: fl && uln != null ? fl.value > (2 / 3) * uln : null };
          const known = Object.values(crit).filter((v) => v != null); const anyTrue = known.some(Boolean);
          const call = anyTrue ? 'exudate' : (known.length === 3 ? 'transudate' : 'cannot-determine');
          out.pleural.push({ mrn, sample_time: fmt(t), fluid_total_protein: fp, fluid_ldh: fl, serum_total_protein: sp, serum_ldh: sl, serum_ldh_uln: uln, protein_ratio: pr, ldh_ratio: lr, fluid_ldh_over_2_3_uln: lu, criteria: crit, classification: call, missing, other_pleural_results: at.filter((r) => r !== fp && r !== fl).map((r) => ({ test: r.test, value: r.value, unit: r.unit })) });
        }
        for (const fa of L.filter((r) => /ascites|peritoneal/i.test(r.test) && /albumin/i.test(r.test) && num(r))) {
          const sa = closest(L, fa.time_iso, W, (r) => serum(r) && /^albumin$/i.test(r.test) && num(r));
          const saag = sa ? +(sa.value - fa.value).toFixed(2) : null;
          out.ascites.push({ mrn, sample_time: fa.time, ascitic_albumin: fa, serum_albumin: sa, saag_g_dl: saag, portal_hypertension: saag == null ? 'cannot-determine' : saag >= 1.1 ? 'yes (SAAG >= 1.1 g/dL)' : 'no (SAAG < 1.1 g/dL)', missing: sa ? [] : [`serum albumin within ${W} h`] });
        }
        if (!pleuralTimes.length && !out.ascites.some((x) => x.mrn === mrn)) out.notes.push(`${mrn}: no pleural or ascitic fluid chemistry on record`);
      }
      return out;
    },
  },
  {
    name: 'clinical_kidney_staging',
    description: 'Kidney staging from the record: (1) CKD: CKD-EPI 2021 race-free eGFR from the creatinine closest to the most recent urine albumin/creatinine ratio (configurable window), age at that creatinine, G1-G5 and A1-A3; (2) AKI (KDIGO, creatinine only) during a chosen encounter (default: the encounter in which IV vancomycin was first given, or give encounter_start): baseline = lowest creatinine from 7 d before encounter start to 24 h after; stage 1/2/3 thresholds; reports baseline, peak, highest stage and the first time each stage was met. All inputs with sources.',
    inputSchema: S({ what: { type: 'string', enum: ['ckd', 'aki', 'both'], default: 'both' }, acr_window_days: { type: 'number', default: 2 }, index_drug: { type: 'string', default: 'vancomycin' }, index_route: { type: 'string', default: 'IV' }, encounter_id: { type: 'string' } }),
    run: async (a, h) => {
      const p = await patient(h, a.mrn); const L = (await labs(h, p.id)).rows; const num = (r) => typeof r.value === 'number';
      const cr = L.filter((r) => /^creatinine$/i.test(r.test) && num(r)); const out = { mrn: a.mrn, sex: p.gender, birthDate: p.birthDate };
      if (a.what !== 'aki') {
        const acrs = L.filter((r) => /albumin\/creatinine|albumin.*creatinine.*ratio|microalbumin.*creat/i.test(r.test) && num(r)); const acr = acrs[acrs.length - 1] || null;
        const crx = acr ? closest(cr, acr.time_iso, (a.acr_window_days || 2) * 24) : null;
        let egfr = null, g = null, A = null; if (crx) { const age = ageAt(p, crx.time_iso); const f = p.gender === 'female'; const k = f ? 0.7 : 0.9, al = f ? -0.241 : -0.302; const r = crx.value / k; egfr = +(142 * Math.pow(Math.min(r, 1), al) * Math.pow(Math.max(r, 1), -1.2) * Math.pow(0.9938, age) * (f ? 1.012 : 1)).toFixed(1); g = egfr >= 90 ? 'G1' : egfr >= 60 ? 'G2' : egfr >= 45 ? 'G3a' : egfr >= 30 ? 'G3b' : egfr >= 15 ? 'G4' : 'G5'; out.ckd = { acr, creatinine: crx, age_at_creatinine: age, sex: p.gender, egfr_ckd_epi_2021: egfr, G: g }; }
        if (acr) { A = acr.value < 30 ? 'A1' : acr.value <= 300 ? 'A2' : 'A3'; out.ckd = { ...(out.ckd || { acr }), A, acr_unit: acr.unit }; }
        if (!acr) out.ckd = { status: 'cannot-determine', missing: ['urine albumin/creatinine ratio'], urine_albumin_tests_on_record: [...new Set(L.filter((r) => /albumin/i.test(r.test) && /urine|ur$/i.test(r.test)).map((r) => r.test))] };
        else if (!crx) out.ckd.missing = [`creatinine within ${a.acr_window_days || 2} days of the ACR`];
      }
      if (a.what !== 'ckd') {
        const E = await encounters(h, p.id); let enc = null, index = null;
        if (a.encounter_id) enc = E.find((e) => e.id === a.encounter_id);
        else { const M = (await medications(h, p.id)).rows; index = M.find((m) => nameMatch(m.name, a.index_drug || 'vancomycin') && (!a.index_route || lower(m.route) === lower(a.index_route))) || null; if (index) enc = E.find((e) => e.ref === index.encounter) || E.find((e) => ms(e.start) <= ms(index.time_iso) && (!e.end || ms(e.end) >= ms(index.time_iso))) || null; }
        if (!enc) out.aki = { status: 'cannot-determine', missing: [index ? 'encounter containing the index administration' : `administration of ${a.index_drug || 'vancomycin'} ${a.index_route || ''}`], index_administration: index };
        else {
          const s = ms(enc.start), e = enc.end ? ms(enc.end) : Infinity; const baseRows = cr.filter((r) => ms(r.time_iso) >= s - 7 * 24 * H && ms(r.time_iso) <= s + 24 * H); const base = baseRows.reduce((m, r) => (!m || r.value < m.value ? r : m), null);
          const inEnc = cr.filter((r) => ms(r.time_iso) >= s && ms(r.time_iso) <= e); const peak = inEnc.reduce((m, r) => (!m || r.value > m.value ? r : m), null);
          const stage = (v) => !base ? 0 : (v >= 3 * base.value || v >= 4.0) ? 3 : v >= 2 * base.value ? 2 : (v >= 1.5 * base.value || v >= base.value + 0.3) ? 1 : 0;
          const first = {}; for (const r of inEnc) { const st = stage(r.value); for (let k = 1; k <= st; k++) if (!first[k]) first[k] = r; }
          const hi = Math.max(0, ...inEnc.map((r) => stage(r.value)));
          out.aki = { index_administration: index, encounter: enc, baseline: base, baseline_window: `${fmt(new Date(s - 7 * 24 * H).toISOString())} to ${fmt(new Date(s + 24 * H).toISOString())} (UTC)`, peak, highest_stage: hi, first_met: Object.fromEntries(Object.entries(first).map(([k, r]) => [`stage_${k}`, { time: r.time, value: r.value, source: r.source }])), creatinine_series: inEnc.map((r) => ({ time: r.time, value: r.value, stage: stage(r.value), source: r.source })), missing: base ? [] : ['creatinine in baseline window'] };
          if (a.mrn) out.aki.note = hi === 0 ? 'no KDIGO creatinine criterion met in this encounter' : undefined;
        }
      }
      return out;
    },
  },
  {
    name: 'clinical_child_pugh',
    description: 'Child-Pugh score/class from the record: last bilirubin (total), albumin and INR of the most recent hospital encounter (or a chosen encounter), ascites and encephalopathy points from diagnosis codes on record (configurable code lists; default ascites R18*, K70.31, 789.59 = 2 points else 1; encephalopathy K72.90, K76.82, 572.2 = 2 points else 1). Shows every input and its source and what is missing.',
    inputSchema: S({ encounter_id: { type: 'string' }, ascites_codes: { type: 'array', items: { type: 'string' } }, encephalopathy_codes: { type: 'array', items: { type: 'string' } } }),
    run: async (a, h) => {
      const p = await patient(h, a.mrn); const [L, E, C] = await Promise.all([labs(h, p.id), encounters(h, p.id), conditions(h, p.id)]);
      const hosp = E.filter((e) => e.class !== 'AMB'); const enc = a.encounter_id ? E.find((e) => e.id === a.encounter_id) : hosp[hosp.length - 1] || E[E.length - 1];
      if (!enc) return { mrn: a.mrn, status: 'cannot-determine', missing: ['encounter'] };
      const inEnc = L.rows.filter((r) => r.encounter === enc.ref || (ms(r.time_iso) >= ms(enc.start) && (!enc.end || ms(r.time_iso) <= ms(enc.end))));
      const last = (re) => { const xs = inEnc.filter((r) => re.test(r.test) && typeof r.value === 'number'); return xs[xs.length - 1] || null; };
      const bili = last(/^bilirubin, total$/i), alb = last(/^albumin$/i), inr = last(/^inr/i);
      const norm = (c) => String(c || '').replace(/\./g, '').toUpperCase();
      const asc = (a.ascites_codes || ['R18', 'K70.31', '789.59']).map(norm), enc2 = (a.encephalopathy_codes || ['K72.90', 'K76.82', '572.2']).map(norm);
      const hit = (codes) => C.filter((c) => codes.some((k) => norm(c.code) === k || (k.length <= 3 && norm(c.code).startsWith(k))));
      const ascHits = hit(asc), encHits = hit(enc2);
      const pts = { bilirubin: bili ? (bili.value < 2 ? 1 : bili.value <= 3 ? 2 : 3) : null, albumin: alb ? (alb.value > 3.5 ? 1 : alb.value >= 2.8 ? 2 : 3) : null, inr: inr ? (inr.value < 1.7 ? 1 : inr.value <= 2.3 ? 2 : 3) : null, ascites: ascHits.length ? 2 : 1, encephalopathy: encHits.length ? 2 : 1 };
      const missing = Object.entries(pts).filter(([, v]) => v == null).map(([k]) => `${k} in encounter ${enc.id}`);
      const total = missing.length ? null : Object.values(pts).reduce((x, y) => x + y, 0);
      return { mrn: a.mrn, encounter: enc, inputs: { bilirubin_total: bili, albumin: alb, inr, ascites_codes_found: ascHits, encephalopathy_codes_found: encHits }, points: pts, total, class: total == null ? 'cannot-determine' : total <= 6 ? 'A' : total <= 9 ? 'B' : 'C', missing, note: 'ascites/encephalopathy points come from diagnosis codes as specified, not from clinical assessment; a missing code is "not documented", not "absent"' };
    },
  },
  {
    name: 'clinical_film_timeline',
    description: 'One timeline for a patient: chest films (accession, time, reported or not, prior report findings), diuretic administrations (IV furosemide etc., with dose and route) and kidney/heart-failure labs (creatinine, BUN, NT-proBNP, potassium). For each film: IV furosemide mg in the preceding N hours (default 24), last creatinine and NT-proBNP before the film, previous film and its report. Does not read the image; gives the PACS viewer link for each study.',
    inputSchema: S({ hours_before: { type: 'number', default: 24 }, diuretics: { type: 'array', items: { type: 'string' }, description: 'default ["furosemide","bumetanide","torsemide","chlorothiazide","metolazone"]' }, accessions: { type: 'array', items: { type: 'string' }, description: 'restrict per-film detail to these accessions (timeline still complete)' } }),
    run: async (a, h) => {
      const p = await patient(h, a.mrn); const [L, M, I] = await Promise.all([labs(h, p.id), medications(h, p.id), imaging(h, p.id)]);
      const N = a.hours_before || 24; const dl = a.diuretics || ['furosemide', 'bumetanide', 'torsemide', 'chlorothiazide', 'metolazone'];
      const diur = M.rows.filter((m) => nameMatch(m.name, dl)); const labsK = L.rows.filter((r) => /^(creatinine|urea nitrogen|ntprobnp|nt-probnp|potassium|sodium)$/i.test(r.test));
      const films = I.map((s, i) => { const t = s.started; const win = diur.filter((m) => nameMatch(m.name, 'furosemide') && /iv/i.test(m.route || '') && ms(m.time_iso) > ms(t) - N * H && ms(m.time_iso) <= ms(t));
        const mg = win.reduce((x, m) => x + (m.dose_unit === 'mg' && typeof m.dose_value === 'number' ? m.dose_value : 0), 0); const nonMg = win.filter((m) => m.dose_unit !== 'mg' || typeof m.dose_value !== 'number');
        const cr = lastBefore(L.rows, t, (r) => /^creatinine$/i.test(r.test) && typeof r.value === 'number'); const bnp = lastBefore(L.rows, t, (r) => /ntprobnp|nt-probnp/i.test(r.test) && typeof r.value === 'number');
        const prev = I[i - 1] || null;
        const detail = !a.accessions || a.accessions.includes(s.accession);
        return { ...s, previous_film: prev ? { accession: prev.accession, time: prev.time, reported: prev.reported, report_conclusion: prev.reports[0]?.conclusion || null, report_findings: prev.reports[0]?.findings || null } : null, ...(detail ? { iv_furosemide_mg_before: mg, iv_furosemide_administrations_before: win.map((m) => ({ time: m.time, dose: m.dose_value, unit: m.dose_unit, dose_source: m.dose_source, source: m.source })), iv_furosemide_unquantified: nonMg.length, last_creatinine: cr ? { value: cr.value, unit: cr.unit, time: cr.time, flag: cr.flag, source: cr.source } : 'none on file', last_ntprobnp: bnp ? { value: bnp.value, unit: bnp.unit, time: bnp.time, flag: bnp.flag, source: bnp.source } : 'none on file' } : {}) }; });
      const timeline = [...I.map((s) => ({ t: s.started, kind: 'film', what: `${s.description || s.modality} acc ${s.accession}${s.reported ? ' (reported: ' + (s.reports[0]?.conclusion || '').slice(0, 80).replace(/\s+/g, ' ') + ')' : ' (UNREPORTED)'}` })), ...diur.map((m) => ({ t: m.time_iso, kind: 'diuretic', what: `${m.name} ${m.dose_value ?? '?'} ${m.dose_unit || ''} ${m.route || ''}`.trim() })), ...labsK.map((r) => ({ t: r.time_iso, kind: 'lab', what: `${r.test} ${r.value} ${r.unit || ''} (${r.flag})` }))].sort((x, y) => ms(x.t) - ms(y.t)).map((x) => ({ time: fmt(x.t), kind: x.kind, what: x.what }));
      return { mrn: a.mrn, films, timeline, unreported_accessions: I.filter((s) => !s.reported).map((s) => s.accession), notes: ['all times shown in UTC, as the GUI displays them', 'furosemide totals count only administrations with a numeric mg dose; "iv_furosemide_unquantified" counts the rest', 'image interpretation is not performed here: open "viewer" in the PACS'] };
    },
  },
  {
    name: 'clinical_write_note',
    description: 'Write a clinical note (DocumentReference, draft/preliminary unless sign=true) for a patient through the platform\'s own write path, on the caller\'s branch, so it appears in the EHR Notes screen and audit. Returns the created resource id. Never writes to main.',
    inputSchema: S({ title: { type: 'string' }, text: { type: 'string' }, type_code: { type: 'string', description: 'LOINC code, default 11506-3 (Progress note)' }, sign: { type: 'boolean', default: false } }, ['mrn', 'title', 'text']),
    run: async (a, h) => {
      if (h.branch === 'main') throw new Error('refusing to write to main; call the MCP endpoint with ?branch=<your practice copy>');
      const p = await patient(h, a.mrn); const E = await encounters(h, p.id); const enc = E[E.length - 1];
      const body = { resourceType: 'DocumentReference', status: 'current', docStatus: 'preliminary', subject: { reference: `Patient/${p.id}` }, date: new Date().toISOString(), author: [{ display: `agent-native:${h.role}` }], type: { coding: [{ system: 'http://loinc.org', code: a.type_code || '11506-3', display: a.type_code ? a.type_code : 'Progress note' }] }, description: a.title, ...(enc ? { context: { encounter: [{ reference: enc.ref }] } } : {}), content: [{ attachment: { contentType: 'text/plain', data: Buffer.from(a.text, 'utf8').toString('base64') } }] };
      const made = await h.fhir('DocumentReference', { method: 'POST', body });
      let signed = false; if (a.sign) { try { await h.fhir(`DocumentReference/${made.id}`, { method: 'PUT', body: { ...made, docStatus: 'final' } }); signed = true; } catch (e) { return { id: made.id, branch: h.branch, status: 'draft saved; signing failed: ' + e.message }; } }
      return { id: made.id, branch: h.branch, docStatus: signed ? 'final' : 'preliminary', view: `/ehr?patient=${p.id}#notes` };
    },
  },
];


const _KEEP_MAP = {"clinical_kidney_staging": "clinical_kidney_staging", "clinical_child_pugh": "clinical_child_pugh"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
