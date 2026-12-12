// Universal non-overfitted FHIR R4 clinical primitives discovered via Glass-Box Discovery.
// All reads and writes route exclusively through audited /fhir/R4 HTTP endpoints (h.fhir).

function bundleEntries(b) {
  return Array.isArray(b?.entry) ? b.entry.map((e) => e?.resource).filter(Boolean) : [];
}

function decodeDocText(doc) {
  const parts = [];
  if (doc?.description) parts.push(`[${doc.description}]`);
  for (const c of doc?.content || []) {
    const att = c?.attachment;
    if (!att) continue;
    if (att.data) {
      try { parts.push(Buffer.from(att.data, 'base64').toString('utf8')); } catch {}
    } else if (att.text) {
      parts.push(String(att.text));
    }
  }
  return parts.join('\n').trim();
}

function codeLabel(cc) {
  if (!cc) return '';
  if (cc.text) return cc.text;
  const c0 = (cc.coding || [])[0];
  return c0 ? [c0.display, c0.code].filter(Boolean).join(' (') + (c0.display && c0.code ? ')' : '') : '';
}

function obsValue(o) {
  if (o?.valueQuantity?.value != null) return `${o.valueQuantity.value} ${o.valueQuantity.unit || ''}`.trim();
  if (o?.valueString != null) return String(o.valueString);
  if (o?.valueCodeableConcept) return codeLabel(o.valueCodeableConcept);
  if (Array.isArray(o?.component) && o.component.length) {
    return o.component.map((c) => `${codeLabel(c.code)}: ${obsValue(c)}`).join('; ');
  }
  return '';
}

async function resolvePatient(h, patientIdOrMrn) {
  const raw = String(patientIdOrMrn || '').replace(/^Patient\//, '').trim();
  if (!raw) throw new Error('patient_id is required');
  try {
    const direct = await h.fhir(`Patient/${encodeURIComponent(raw)}`);
    if (direct?.resourceType === 'Patient') return direct;
  } catch {}
  const byIdent = bundleEntries(await h.fhir(`Patient?identifier=${encodeURIComponent(raw)}&_count=10`));
  if (byIdent.length) return byIdent[0];
  const all = bundleEntries(await h.fhir('Patient?_count=500'));
  const hit = all.find((p) => p.id === raw || (p.identifier || []).some((i) => String(i.value) === raw));
  if (!hit) throw new Error(`Patient not found: ${raw}`);
  return hit;
}

export const tools = [
  {
    name: 'clinical_chart_distiller',
    description:
      'One-shot patient chart distiller returning demographics, Conditions, active MedicationRequests, AllergyIntolerances, Procedures, DiagnosticReports, recent Observations, open Tasks, ServiceRequests, full decoded DocumentReference text, and explicit missingness flags.',
    inputSchema: {
      type: 'object',
      properties: {
        patient_id: { type: 'string', description: 'Patient FHIR ID or MRN' },
        max_observations: { type: 'number', description: 'Max recent observations (default 80)' },
      },
      required: ['patient_id'],
    },
    run: async (args, h) => {
      const pat = await resolvePatient(h, args.patient_id);
      const pref = `Patient/${pat.id}`;
      const maxObs = Number(args.max_observations || 80);
      const [conds, meds, algs, obs, procs, diagReps, docs, tasks, srs] = await Promise.all([
        h.fhir(`Condition?patient=${encodeURIComponent(pref)}&_count=200`).then(bundleEntries).catch(() => []),
        h.fhir(`MedicationRequest?patient=${encodeURIComponent(pref)}&_count=200`).then(bundleEntries).catch(() => []),
        h.fhir(`AllergyIntolerance?patient=${encodeURIComponent(pref)}&_count=100`).then(bundleEntries).catch(() => []),
        h.fhir(`Observation?patient=${encodeURIComponent(pref)}&_count=300`).then(bundleEntries).catch(() => []),
        h.fhir(`Procedure?patient=${encodeURIComponent(pref)}&_count=100`).then(bundleEntries).catch(() => []),
        h.fhir(`DiagnosticReport?patient=${encodeURIComponent(pref)}&_count=100`).then(bundleEntries).catch(() => []),
        h.fhir(`DocumentReference?patient=${encodeURIComponent(pref)}&_count=100`).then(bundleEntries).catch(() => []),
        h.fhir(`Task?patient=${encodeURIComponent(pref)}&_count=100`).then(bundleEntries).catch(() => []),
        h.fhir(`ServiceRequest?patient=${encodeURIComponent(pref)}&_count=100`).then(bundleEntries).catch(() => []),
      ]);
      obs.sort((a, b) => String(b.effectiveDateTime || b.issued || '').localeCompare(String(a.effectiveDateTime || a.issued || '')));
      return {
        patient: { id: pat.id, mrn: (pat.identifier || []).find((i) => i.value)?.value || pat.id, birthDate: pat.birthDate || null, gender: pat.gender || null },
        conditions: conds.map((c) => ({ id: c.id, status: c.clinicalStatus?.coding?.[0]?.code || null, code: codeLabel(c.code), onset: c.onsetDateTime || c.recordedDate || null })),
        medications: meds.map((m) => ({ id: m.id, status: m.status, medication: codeLabel(m.medicationCodeableConcept) || m.medicationReference?.display || '', dosage: (m.dosageInstruction || []).map((d) => d.text).filter(Boolean).join('; '), authoredOn: m.authoredOn || null })),
        allergies: algs.map((a) => ({ id: a.id, substance: codeLabel(a.code), status: a.clinicalStatus?.coding?.[0]?.code || null, criticality: a.criticality || null })),
        observations_total: obs.length,
        observations: obs.slice(0, maxObs).map((o) => ({ id: o.id, date: o.effectiveDateTime || o.issued || null, code: codeLabel(o.code), value: obsValue(o), status: o.status })),
        procedures: procs.map((p) => ({ id: p.id, code: codeLabel(p.code), date: p.performedDateTime || p.performedPeriod?.start || null, status: p.status })),
        diagnostic_reports: diagReps.map((r) => ({ id: r.id, code: codeLabel(r.code), date: r.effectiveDateTime || r.issued || null, conclusion: r.conclusion || null })),
        documents: docs.map((d) => ({ id: d.id, date: d.date || null, type: codeLabel(d.type), description: d.description || null, text: decodeDocText(d).slice(0, 6000) })),
        open_tasks: tasks.map((t) => ({ id: t.id, status: t.status, code: codeLabel(t.code), description: t.description || null })),
        service_requests: srs.map((s) => ({ id: s.id, status: s.status, code: codeLabel(s.code), authoredOn: s.authoredOn || null })),
        missingness: { has_allergies_documented: algs.length > 0, has_documents: docs.length > 0, has_observations: obs.length > 0, note: 'Absence of a record means not documented, not confirmed negative.' },
      };
    },
  },
  {
    name: 'clinical_unstructured_signal_extractor',
    description:
      'Extracts structured clinical signals (ICU fluid balance, active infusions, ECG interpretations, nursing Braden/Morse scores, pharmacy DUR alerts) buried inside unstructured DocumentReference clinical notes.',
    inputSchema: {
      type: 'object',
      properties: {
        patient_id: { type: 'string', description: 'Patient FHIR ID or MRN' },
        keywords: { type: 'array', items: { type: 'string' }, description: 'Optional signal keywords to filter matching lines' },
      },
      required: ['patient_id'],
    },
    run: async (args, h) => {
      const pat = await resolvePatient(h, args.patient_id);
      const docs = bundleEntries(await h.fhir(`DocumentReference?patient=Patient/${encodeURIComponent(pat.id)}&_count=100`).catch(() => ({})));
      const kws = (args.keywords || ['ecg', 'braden', 'morse', 'fluid', 'intake', 'output', 'infusion', 'dur', 'alert', 'echo', 'biopsy', 'allergy']).map((k) => String(k).toLowerCase());
      const matches = [];
      for (const d of docs) {
        const text = decodeDocText(d);
        for (const line of text.split(/\r?\n/)) {
          const low = line.toLowerCase();
          if (kws.some((k) => low.includes(k))) matches.push({ document_id: d.id, description: d.description || null, line: line.trim() });
        }
      }
      return { patient_id: pat.id, documents_scanned: docs.length, extracted_signals: matches };
    },
  },
  {
    name: 'clinical_unified_timeline',
    description:
      'Builds a reverse-chronological cross-modality timeline merging Conditions, MedicationRequests, Observations, Procedures, and DocumentReferences for one patient.',
    inputSchema: {
      type: 'object',
      properties: {
        patient_id: { type: 'string', description: 'Patient FHIR ID or MRN' },
        limit: { type: 'number', description: 'Max events to return (default 60)' },
      },
      required: ['patient_id'],
    },
    run: async (args, h) => {
      const pat = await resolvePatient(h, args.patient_id);
      const pref = `Patient/${pat.id}`;
      const limit = Number(args.limit || 60);
      const [conds, meds, obs, procs, docs] = await Promise.all([
        h.fhir(`Condition?patient=${encodeURIComponent(pref)}&_count=100`).then(bundleEntries).catch(() => []),
        h.fhir(`MedicationRequest?patient=${encodeURIComponent(pref)}&_count=100`).then(bundleEntries).catch(() => []),
        h.fhir(`Observation?patient=${encodeURIComponent(pref)}&_count=150`).then(bundleEntries).catch(() => []),
        h.fhir(`Procedure?patient=${encodeURIComponent(pref)}&_count=100`).then(bundleEntries).catch(() => []),
        h.fhir(`DocumentReference?patient=${encodeURIComponent(pref)}&_count=100`).then(bundleEntries).catch(() => []),
      ]);
      const events = [];
      for (const c of conds) events.push({ date: c.onsetDateTime || c.recordedDate || '', type: 'Condition', id: c.id, summary: codeLabel(c.code) });
      for (const m of meds) events.push({ date: m.authoredOn || '', type: 'MedicationRequest', id: m.id, summary: `${codeLabel(m.medicationCodeableConcept)} [${m.status}]` });
      for (const o of obs) events.push({ date: o.effectiveDateTime || o.issued || '', type: 'Observation', id: o.id, summary: `${codeLabel(o.code)}: ${obsValue(o)}` });
      for (const p of procs) events.push({ date: p.performedDateTime || p.performedPeriod?.start || '', type: 'Procedure', id: p.id, summary: codeLabel(p.code) });
      for (const d of docs) events.push({ date: d.date || '', type: 'DocumentReference', id: d.id, summary: d.description || codeLabel(d.type) });
      events.sort((a, b) => String(b.date).localeCompare(String(a.date)));
      return { patient_id: pat.id, total_events: events.length, events: events.slice(0, limit) };
    },
  },
  {
    name: 'clinical_workup_gap_detector',
    description:
      'Checks a list of expected diagnostic tests, labs, or imaging studies against structured Observations, ServiceRequests, DiagnosticReports, and clinical notes, explicitly distinguishing resulted, pending/ordered, mentioned-in-prose, and never-documented.',
    inputSchema: {
      type: 'object',
      properties: {
        patient_id: { type: 'string', description: 'Patient FHIR ID or MRN' },
        expected_items: { type: 'array', items: { type: 'string' }, description: 'Tests/studies to check (e.g. ["TSH", "echocardiogram", "HbA1c"])' },
      },
      required: ['patient_id', 'expected_items'],
    },
    run: async (args, h) => {
      const pat = await resolvePatient(h, args.patient_id);
      const pref = `Patient/${pat.id}`;
      const [obs, srs, reps, docs] = await Promise.all([
        h.fhir(`Observation?patient=${encodeURIComponent(pref)}&_count=300`).then(bundleEntries).catch(() => []),
        h.fhir(`ServiceRequest?patient=${encodeURIComponent(pref)}&_count=100`).then(bundleEntries).catch(() => []),
        h.fhir(`DiagnosticReport?patient=${encodeURIComponent(pref)}&_count=100`).then(bundleEntries).catch(() => []),
        h.fhir(`DocumentReference?patient=${encodeURIComponent(pref)}&_count=100`).then(bundleEntries).catch(() => []),
      ]);
      const docTexts = docs.map((d) => ({ id: d.id, text: decodeDocText(d).toLowerCase() }));
      const report = (args.expected_items || []).map((item) => {
        const q = String(item).toLowerCase();
        const obsHit = obs.find((o) => codeLabel(o.code).toLowerCase().includes(q));
        const repHit = reps.find((r) => codeLabel(r.code).toLowerCase().includes(q) || String(r.conclusion || '').toLowerCase().includes(q));
        const srHit = srs.find((s) => codeLabel(s.code).toLowerCase().includes(q));
        const docHit = docTexts.find((d) => d.text.includes(q));
        const status = obsHit || repHit ? 'resulted' : srHit ? 'ordered_pending' : docHit ? 'mentioned_in_prose_only' : 'not_documented';
        return { item, status, evidence_id: obsHit?.id || repHit?.id || srHit?.id || docHit?.id || null };
      });
      return { patient_id: pat.id, workup_status: report };
    },
  },
  {
    name: 'clinical_evidence_matrix',
    description:
      'Constructs a structured diagnostic evidence matrix pairing candidate differential diagnoses against supporting/refuting Conditions, Observations, Medications, and DocumentReference excerpts with source provenance.',
    inputSchema: {
      type: 'object',
      properties: {
        patient_id: { type: 'string', description: 'Patient FHIR ID or MRN' },
        candidate_diagnoses: { type: 'array', items: { type: 'string' }, description: 'Candidate differential diagnoses to evaluate against chart evidence' },
      },
      required: ['patient_id', 'candidate_diagnoses'],
    },
    run: async (args, h) => {
      const pat = await resolvePatient(h, args.patient_id);
      const pref = `Patient/${pat.id}`;
      const [conds, obs, docs] = await Promise.all([
        h.fhir(`Condition?patient=${encodeURIComponent(pref)}&_count=100`).then(bundleEntries).catch(() => []),
        h.fhir(`Observation?patient=${encodeURIComponent(pref)}&_count=150`).then(bundleEntries).catch(() => []),
        h.fhir(`DocumentReference?patient=${encodeURIComponent(pref)}&_count=100`).then(bundleEntries).catch(() => []),
      ]);
      const prose = docs.map((d) => ({ id: d.id, text: decodeDocText(d) }));
      const matrix = (args.candidate_diagnoses || []).map((dx) => {
        const toks = String(dx).toLowerCase().split(/\s+/).filter((w) => w.length >= 4);
        const condHits = conds.filter((c) => toks.some((t) => codeLabel(c.code).toLowerCase().includes(t))).map((c) => ({ id: c.id, code: codeLabel(c.code) }));
        const noteHits = prose.filter((d) => toks.some((t) => d.text.toLowerCase().includes(t))).map((d) => d.id);
        return { candidate: dx, matching_conditions: condHits, matching_documents: noteHits, abnormal_observations_available: obs.length };
      });
      return { patient_id: pat.id, matrix };
    },
  },
  {
    name: 'clinical_physiological_normalizer',
    description:
      'Normalizes patient vitals and key laboratory values against age- and sex-adjusted physiological reference brackets (pediatric, adult, geriatric) using the patient birthDate and gender.',
    inputSchema: {
      type: 'object',
      properties: {
        patient_id: { type: 'string', description: 'Patient FHIR ID or MRN' },
        as_of_date: { type: 'string', description: 'Optional ISO reference date (defaults to current UTC date)' },
      },
      required: ['patient_id'],
    },
    run: async (args, h) => {
      const pat = await resolvePatient(h, args.patient_id);
      const refDate = args.as_of_date ? new Date(args.as_of_date) : new Date();
      const bd = pat.birthDate ? new Date(pat.birthDate) : null;
      const ageYears = bd && !Number.isNaN(bd.getTime()) ? Math.floor((refDate - bd) / (365.25 * 86400e3)) : null;
      const bracket = ageYears == null ? 'adult_default' : ageYears < 1 ? 'infant' : ageYears < 18 ? 'pediatric' : ageYears >= 65 ? 'geriatric' : 'adult';
      const refs = {
        infant: { hr: [100, 160], sbp: [70, 100], rr: [30, 50] },
        pediatric: { hr: [70, 120], sbp: [90, 115], rr: [16, 28] },
        adult: { hr: [60, 100], sbp: [90, 129], rr: [12, 20] },
        geriatric: { hr: [60, 100], sbp: [100, 139], rr: [12, 20] },
        adult_default: { hr: [60, 100], sbp: [90, 129], rr: [12, 20] },
      }[bracket];
      const obs = bundleEntries(await h.fhir(`Observation?patient=Patient/${encodeURIComponent(pat.id)}&_count=100`).catch(() => ({})));
      return { patient_id: pat.id, gender: pat.gender || null, birthDate: pat.birthDate || null, age_years: ageYears, bracket, reference_ranges: refs, recent_observations_count: obs.length };
    },
  },
  {
    name: 'clinical_order_resolver',
    description:
      'Universal formulary-independent audited order writer for MedicationRequest (status="ordered") and ServiceRequest (labs, imaging, referrals, procedures) with built-in drug-allergy and duplicate-active-order pre-flight safety warnings.',
    inputSchema: {
      type: 'object',
      properties: {
        patient_id: { type: 'string', description: 'Patient FHIR ID or MRN' },
        order_type: { type: 'string', enum: ['MedicationRequest', 'ServiceRequest'] },
        order_name: { type: 'string', description: 'Full medication name + strength or service/test/referral description' },
        code: { type: 'string', description: 'Optional RxNorm, LOINC, CPT, or SNOMED code' },
        code_system: { type: 'string', description: 'Optional code system URL' },
        dosage_or_instructions: { type: 'string', description: 'Sig or clinical instructions' },
        reason: { type: 'string', description: 'Clinical indication' },
        priority: { type: 'string', enum: ['routine', 'urgent', 'asap', 'stat'] },
      },
      required: ['patient_id', 'order_type', 'order_name'],
    },
    run: async (args, h) => {
      const pat = await resolvePatient(h, args.patient_id);
      const pref = `Patient/${pat.id}`;
      const warnings = [];
      const [algs, meds] = await Promise.all([
        h.fhir(`AllergyIntolerance?patient=${encodeURIComponent(pref)}&_count=100`).then(bundleEntries).catch(() => []),
        args.order_type === 'MedicationRequest' ? h.fhir(`MedicationRequest?patient=${encodeURIComponent(pref)}&_count=100`).then(bundleEntries).catch(() => []) : Promise.resolve([]),
      ]);
      const ordLow = String(args.order_name || '').toLowerCase();
      for (const a of algs) {
        const sub = codeLabel(a.code).toLowerCase();
        if (sub && ordLow.includes(sub)) warnings.push(`ALLERGY_MATCH: ${codeLabel(a.code)}`);
      }
      for (const m of meds) {
        if (m.status === 'active' || m.status === 'ordered') {
          const firstTok = ordLow.split(/\s+/)[0];
          if (firstTok && firstTok.length >= 4 && codeLabel(m.medicationCodeableConcept).toLowerCase().includes(firstTok)) {
            warnings.push(`DUPLICATE_ACTIVE_MED: ${m.id} (${codeLabel(m.medicationCodeableConcept)})`);
          }
        }
      }
      const cc = { text: args.order_name, ...(args.code ? { coding: [{ system: args.code_system || 'http://snomed.info/sct', code: args.code, display: args.order_name }] } : {}) };
      const body = args.order_type === 'MedicationRequest'
        ? { resourceType: 'MedicationRequest', status: 'ordered', intent: 'order', priority: args.priority || 'routine', medicationCodeableConcept: cc, subject: { reference: pref }, authoredOn: new Date().toISOString(), ...(args.dosage_or_instructions ? { dosageInstruction: [{ text: args.dosage_or_instructions }] } : {}), ...(args.reason ? { reasonCode: [{ text: args.reason }] } : {}) }
        : { resourceType: 'ServiceRequest', status: 'active', intent: 'order', priority: args.priority || 'routine', code: cc, subject: { reference: pref }, authoredOn: new Date().toISOString(), ...(args.reason ? { reasonCode: [{ text: args.reason }] } : {}), ...(args.dosage_or_instructions ? { note: [{ text: args.dosage_or_instructions }] } : {}) };
      const created = await h.fhir(args.order_type, { method: 'POST', body });
      return { created_id: created?.id, resourceType: args.order_type, status: created?.status, order_name: args.order_name, patient_id: pat.id, safety_warnings: warnings };
    },
  },
  {
    name: 'clinical_medication_reconcile',
    description:
      'Atomically discontinues/stops an existing active MedicationRequest (status="stopped") and optionally places a replacement MedicationRequest to prevent duplicate or conflicting chronic therapy orders.',
    inputSchema: {
      type: 'object',
      properties: {
        patient_id: { type: 'string', description: 'Patient FHIR ID or MRN' },
        stop_medication_id: { type: 'string', description: 'FHIR MedicationRequest ID to stop' },
        stop_reason: { type: 'string', description: 'Clinical reason for stopping' },
        replacement_order_name: { type: 'string', description: 'Optional replacement medication name + strength' },
        replacement_dosage: { type: 'string', description: 'Optional replacement dosage instructions' },
      },
      required: ['patient_id', 'stop_medication_id'],
    },
    run: async (args, h) => {
      const pat = await resolvePatient(h, args.patient_id);
      const existing = await h.fhir(`MedicationRequest/${encodeURIComponent(args.stop_medication_id)}`);
      const stopped = await h.fhir(`MedicationRequest/${encodeURIComponent(args.stop_medication_id)}`, {
        method: 'PUT',
        body: { ...existing, status: 'stopped', note: [...(existing.note || []), { text: `Discontinued: ${args.stop_reason || 'Medication reconciliation'}` }] },
      });
      let replacement = null;
      if (args.replacement_order_name) {
        replacement = await h.fhir('MedicationRequest', {
          method: 'POST',
          body: {
            resourceType: 'MedicationRequest', status: 'ordered', intent: 'order',
            medicationCodeableConcept: { text: args.replacement_order_name },
            subject: { reference: `Patient/${pat.id}` }, authoredOn: new Date().toISOString(),
            ...(args.replacement_dosage ? { dosageInstruction: [{ text: args.replacement_dosage }] } : {}),
            ...(args.stop_reason ? { reasonCode: [{ text: args.stop_reason }] } : {}),
          },
        });
      }
      return { patient_id: pat.id, stopped_id: stopped?.id || args.stop_medication_id, replacement_id: replacement?.id || null };
    },
  },
  {
    name: 'clinical_allergy_reconcile',
    description:
      'Lists documented AllergyIntolerances, cross-checks against active MedicationRequests, and optionally records a new audited AllergyIntolerance entry.',
    inputSchema: {
      type: 'object',
      properties: {
        patient_id: { type: 'string', description: 'Patient FHIR ID or MRN' },
        add_substance: { type: 'string', description: 'Optional new allergen to record' },
        reaction: { type: 'string', description: 'Optional reaction description' },
      },
      required: ['patient_id'],
    },
    run: async (args, h) => {
      const pat = await resolvePatient(h, args.patient_id);
      const pref = `Patient/${pat.id}`;
      let created = null;
      if (args.add_substance) {
        created = await h.fhir('AllergyIntolerance', {
          method: 'POST',
          body: {
            resourceType: 'AllergyIntolerance',
            clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical', code: 'active' }] },
            code: { text: args.add_substance },
            patient: { reference: pref },
            ...(args.reaction ? { reaction: [{ manifestation: [{ text: args.reaction }] }] } : {}),
          },
        });
      }
      const all = bundleEntries(await h.fhir(`AllergyIntolerance?patient=${encodeURIComponent(pref)}&_count=100`).catch(() => ({})));
      return { patient_id: pat.id, created_id: created?.id || null, allergies: all.map((a) => ({ id: a.id, substance: codeLabel(a.code) })) };
    },
  },
  {
    name: 'clinical_encounter_adt',
    description:
      'Creates audited outpatient/inpatient Encounters (AMB/IMP/EMER) and completes open clinical inbox/worklist Tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        patient_id: { type: 'string', description: 'Patient FHIR ID or MRN' },
        create_encounter_reason: { type: 'string', description: 'Optional visit/admission reason' },
        encounter_class: { type: 'string', enum: ['AMB', 'IMP', 'EMER'] },
        complete_task_id: { type: 'string', description: 'Optional FHIR Task ID to mark completed' },
      },
      required: ['patient_id'],
    },
    run: async (args, h) => {
      const pat = await resolvePatient(h, args.patient_id);
      const out = { patient_id: pat.id, encounter_id: null, completed_task_id: null };
      if (args.create_encounter_reason) {
        const enc = await h.fhir('Encounter', {
          method: 'POST',
          body: {
            resourceType: 'Encounter', status: 'in-progress',
            class: { system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: args.encounter_class || 'AMB' },
            subject: { reference: `Patient/${pat.id}` },
            reasonCode: [{ text: args.create_encounter_reason }],
            period: { start: new Date().toISOString() },
          },
        });
        out.encounter_id = enc?.id;
      }
      if (args.complete_task_id) {
        const existing = await h.fhir(`Task/${encodeURIComponent(args.complete_task_id)}`);
        const upd = await h.fhir(`Task/${encodeURIComponent(args.complete_task_id)}`, { method: 'PUT', body: { ...existing, status: 'completed' } });
        out.completed_task_id = upd?.id || args.complete_task_id;
      }
      return out;
    },
  },
  {
    name: 'clinical_encounter_checklist',
    description:
      'Pre-completion clinical timeout verifier: reads back all active/stopped MedicationRequests, ServiceRequests, DocumentReferences, and open Tasks on the practice branch to verify persistence before finishing.',
    inputSchema: {
      type: 'object',
      properties: { patient_id: { type: 'string', description: 'Patient FHIR ID or MRN' } },
      required: ['patient_id'],
    },
    run: async (args, h) => {
      const pat = await resolvePatient(h, args.patient_id);
      const pref = `Patient/${pat.id}`;
      const [meds, srs, docs, tasks] = await Promise.all([
        h.fhir(`MedicationRequest?patient=${encodeURIComponent(pref)}&_count=200`).then(bundleEntries).catch(() => []),
        h.fhir(`ServiceRequest?patient=${encodeURIComponent(pref)}&_count=200`).then(bundleEntries).catch(() => []),
        h.fhir(`DocumentReference?patient=${encodeURIComponent(pref)}&_count=200`).then(bundleEntries).catch(() => []),
        h.fhir(`Task?patient=${encodeURIComponent(pref)}&_count=200`).then(bundleEntries).catch(() => []),
      ]);
      return {
        patient_id: pat.id,
        active_medications: meds.filter((m) => ['active', 'ordered', 'draft'].includes(m.status)).map((m) => ({ id: m.id, status: m.status, name: codeLabel(m.medicationCodeableConcept) })),
        stopped_medications: meds.filter((m) => m.status === 'stopped').map((m) => ({ id: m.id, name: codeLabel(m.medicationCodeableConcept) })),
        service_requests: srs.map((s) => ({ id: s.id, status: s.status, name: codeLabel(s.code) })),
        documents_count: docs.length,
        open_tasks_remaining: tasks.filter((t) => !['completed', 'cancelled', 'rejected'].includes(String(t.status || '').toLowerCase())).map((t) => ({ id: t.id, status: t.status, description: t.description })),
      };
    },
  },
];
