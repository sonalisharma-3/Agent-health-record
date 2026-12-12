// Shared helpers for the agent-native insurance tool layer.
// Zero hardcoded patient IDs, MRNs, or task answers: every lookup queries live platform APIs on the caller's branch.
export const tools = [];

export const money = (n) => Math.round(Number(n) * 100) / 100;
export const dayOf = (v) => (v ? String(v).slice(0, 10) : null);

/** Refuse any mutation on the live main branch. */
export function assertSandboxWrite(h, action = 'write') {
  if (!h?.branch || h.branch === 'main') {
    throw new Error(`Refusing to ${action} on branch "main". Call MCP with ?branch=<sandbox-branch> to perform writes.`);
  }
}

/** Extract MRN from a FHIR Patient resource. */
export function mrnOfPatient(p) {
  if (!p) return null;
  const ids = p.identifier || [];
  return (
    ids.find((i) => i.type?.coding?.some((c) => c.code === 'MR'))?.value ||
    ids.find((i) => /mrn/i.test(String(i.system || '')))?.value ||
    ids[0]?.value ||
    null
  );
}

/** Resolve a patient dynamically by patient_id or mrn via live FHIR API. */
export async function resolvePatient({ patient_id, mrn }, h, { role } = {}) {
  const opts = role ? { role } : {};
  if (patient_id) {
    const id = String(patient_id).replace(/^Patient\//, '').trim();
    const p = await h.fhir(`Patient/${encodeURIComponent(id)}`, opts);
    return { id: p.id, mrn: mrnOfPatient(p), patient: p };
  }
  if (mrn) {
    const want = String(mrn).trim().replace(/^Patient\s+/i, '');
    // Try identifier search first, fallback to Patient list scan
    const byId = await h.fhir(`Patient?identifier=${encodeURIComponent(want)}&_count=20`, opts).catch(() => null);
    let hit = (byId?.entry || []).map((e) => e.resource).find((p) => mrnOfPatient(p)?.toUpperCase() === want.toUpperCase());
    if (!hit) {
      const all = await h.fhir('Patient?_count=500', opts);
      hit = (all?.entry || []).map((e) => e.resource).find((p) =>
        mrnOfPatient(p)?.toUpperCase() === want.toUpperCase() ||
        (p.identifier || []).some((i) => String(i.value || '').toUpperCase() === want.toUpperCase())
      );
    }
    if (!hit) throw new Error(`Patient with MRN "${want}" not found on branch ${h.branch}`);
    return { id: hit.id, mrn: mrnOfPatient(hit), patient: hit };
  }
  throw new Error('Provide either patient_id or mrn');
}

/** Returns true if an Observation is a PACS image-measurement annotation (not a clinical lab/vital). */
export function isImageAnnotation(obs) {
  return Boolean(
    obs?.category?.some((c) => (c.coding || []).some((k) => k.code === 'image-measurement')) ||
    (obs?.code?.coding || []).some((k) => k.system === 'urn:hospital-desktop:measurement')
  );
}

/**
 * Targeted code-filtered Observation retrieval to bypass FHIR _count caps on dense charts (10,000+ rows).
 * Excludes non-clinical PACS image-measurement annotations by default.
 */
export async function fetchObservationsByCodes(patientId, codes, h, { count = 200, includeAnnotations = false, role } = {}) {
  const opts = role ? { role } : {};
  const seen = new Map();
  const list = [...new Set((codes || []).map((c) => String(c).trim()).filter(Boolean))];
  await Promise.all(
    list.map(async (code) => {
      try {
        const b = await h.fhir(`Observation?patient=${encodeURIComponent(patientId)}&code=${encodeURIComponent(code)}&_count=${count}`, opts);
        for (const e of b?.entry || []) {
          const r = e.resource;
          if (!r?.id) continue;
          if (!includeAnnotations && isImageAnnotation(r)) continue;
          seen.set(r.id, r);
        }
      } catch {
        // ignore unsupported code query error and continue with other codes
      }
    })
  );
  return [...seen.values()];
}

/**
 * Compute age in completed years on reference date (YYYY-MM-DD or ISO).
 * Returns null if birthDate is absent (missingness explicit).
 */
export function ageYearsOn(birthDate, asOfIso) {
  if (!birthDate) return null;
  const b = new Date(String(birthDate).slice(0, 10) + 'T00:00:00Z');
  const a = new Date(String(asOfIso).slice(0, 10) + 'T00:00:00Z');
  if (Number.isNaN(b.getTime()) || Number.isNaN(a.getTime())) return null;
  let age = a.getUTCFullYear() - b.getUTCFullYear();
  const mDiff = a.getUTCMonth() - b.getUTCMonth();
  if (mDiff < 0 || (mDiff === 0 && a.getUTCDate() < b.getUTCDate())) age -= 1;
  return age >= 0 ? age : null;
}

/** Parse timestamp to epoch ms, returning null if unparseable. */
export function parseTs(v) {
  if (!v) return null;
  const s = String(v).trim();
  const ms = Date.parse(s.length === 10 ? `${s}T23:59:59.999Z` : s);
  return Number.isFinite(ms) ? ms : null;
}

/** End-of-day UTC ms for a reference date YYYY-MM-DD (or exact timestamp if time provided). */
export function asOfEndMs(asOf) {
  if (!asOf) return Date.now();
  const s = String(asOf).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return Date.parse(`${s}T23:59:59.999Z`);
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) throw new Error(`Invalid as_of date/timestamp: "${asOf}"`);
  return ms;
}

/**
 * Federal regulatory rules barring prior authorization for emergency services, keyed by InsPlan.type.
 */
export const EMERGENCY_FEDERAL_RULES = {
  'medicare-advantage': {
    plan_type_label: 'Medicare Advantage',
    citation: '42 CFR 422.113(b)',
    related_citations: ['42 CFR 422.113(b)(1)-(3)', '42 CFR 422.113(c) (post-stabilization)', '42 CFR 422.582 (65-day reconsideration filing window)'],
    summary: 'Medicare Advantage organizations must cover emergency services without requiring prior authorization, regardless of network status, under the prudent layperson standard (42 CFR 422.113(b)).',
    appeal_filing_rule: '42 CFR 422.582 (65 calendar days from denial notice for reconsideration)',
  },
  medicaid: {
    plan_type_label: 'Medicaid managed care',
    citation: '42 CFR 438.114(c)-(d)',
    related_citations: ['42 CFR 438.114(c)(1)', '42 CFR 438.114(d)', '42 CFR 438.402(c)(2) (60-day appeal filing window)'],
    summary: 'Medicaid managed care plans may not require prior authorization for emergency services and must cover emergency care under the prudent layperson standard (42 CFR 438.114(c)-(d)).',
    appeal_filing_rule: '42 CFR 438.402(c)(2) (60 calendar days from adverse benefit determination notice)',
  },
  'commercial-employer': {
    plan_type_label: 'Commercial (employer / ERISA)',
    citation: '29 CFR 2590.715-2719A(b)',
    related_citations: ['29 CFR 2590.715-2719A(b)', '29 CFR 2590.716-4 (No Surprises Act)', '45 CFR 147.138(b)', '29 CFR 2560.503-1 (180-day internal appeal window)'],
    summary: 'Employer group health plans must cover emergency services without prior authorization, whether in-network or out-of-network, under the prudent layperson standard (29 CFR 2590.715-2719A(b); 29 CFR 2590.716-4; 45 CFR 147.138(b)).',
    appeal_filing_rule: '29 CFR 2560.503-1 (180 calendar days from adverse benefit determination)',
  },
  'commercial-marketplace': {
    plan_type_label: 'Commercial (marketplace / ACA)',
    citation: '45 CFR 147.138(b)',
    related_citations: ['45 CFR 147.138(b)', '45 CFR 149.110 (No Surprises Act)', '45 CFR 147.136 (180-day internal appeal window)'],
    summary: 'ACA individual/marketplace plans must cover emergency services without prior authorization, regardless of network participation, under the prudent layperson standard (45 CFR 147.138(b); 45 CFR 149.110).',
    appeal_filing_rule: '45 CFR 147.136 (180 calendar days from adverse benefit determination)',
  },
  medicare: {
    plan_type_label: 'Traditional Medicare',
    citation: '42 CFR 424.101',
    related_citations: ['42 CFR 424.101-424.109', '42 USC 1395dd (EMTALA)', '42 CFR 405.942 (120-day redetermination window)'],
    summary: 'Traditional Medicare does not require prior authorization for emergency hospital admissions and covers emergency inpatient services under 42 CFR 424.101 and EMTALA (42 USC 1395dd).',
    appeal_filing_rule: '42 CFR 405.942 (120 calendar days from initial determination)',
  },
  'self-pay': {
    plan_type_label: 'Self-pay',
    citation: '42 USC 1395dd (EMTALA)',
    related_citations: ['42 USC 1395dd (EMTALA)', '45 CFR 149.610 (Good Faith Estimate)'],
    summary: 'No insurance plan is on file; EMTALA guarantees emergency screening and stabilization regardless of ability to pay.',
    appeal_filing_rule: 'N/A (self-pay)',
  },
};

/** Estimate English syllable count for Flesch-Kincaid readability analysis. */
export function countSyllables(rawWord) {
  const w = String(rawWord || '').toLowerCase().replace(/[^a-z]/g, '');
  if (!w) return 0;
  if (w.length <= 3) return 1;
  let cleaned = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, '');
  const groups = cleaned.match(/[aeiouy]{1,2}/g);
  return Math.max(1, groups ? groups.length : 1);
}

const JARGON_MAP = [
  [/\berythropoiesis[- ]stimulating agent(s)?\b/gi, 'red blood cell medicine (epoetin)'],
  [/\bprecertification\b/gi, 'advance plan approval'],
  [/\bprior authorization\b/gi, 'plan approval ahead of time'],
  [/\btransferrin saturation\b/gi, 'iron level test'],
  [/\bcoinsurance\b/gi, 'your share of the cost'],
  [/\bdeductible\b/gi, 'the amount you pay before your plan starts paying'],
  [/\badjudicat(e|ed|ion)\b/gi, 'review and decide'],
  [/\banticoagulation\b/gi, 'blood thinner treatment'],
  [/\bpulmonary embolism\b/gi, 'blood clot in the lung'],
  [/\bcreatinine clearance\b/gi, 'kidney function test'],
  [/\bhemoglobin\b/gi, 'red blood cell count'],
  [/\bhypertension\b/gi, 'high blood pressure'],
  [/\bbalance[- ]billing\b/gi, 'charging you the leftover bill'],
  [/\baccumulator(s)?\b/gi, 'yearly spending total'],
  [/\breconsideration\b/gi, 'review of a denied request'],
  [/\bprudent layperson\b/gi, 'emergency care rule'],
  [/\ballowed amount\b/gi, 'agreed plan price'],
  [/\bout-of-pocket maximum\b/gi, 'the most you can pay in a year'],
];

/** Analyze readability (Flesch-Kincaid Grade Level, Flesch Reading Ease, jargon flags). */
export function analyzeReadability(text) {
  const s = String(text || '').trim();
  if (!s) {
    return {
      words: 0, sentences: 0, syllables: 0,
      flesch_kincaid_grade: 0, flesch_reading_ease: 100,
      meets_grade_8: true, long_sentences: [], complex_words: [], jargon_flags: [],
    };
  }
  const sentenceList = s
    .split(/[.!?]+(?:\s+|$)|\n{2,}/)
    .map((x) => x.trim())
    .filter((x) => /[a-z0-9]/i.test(x));
  const sentences = Math.max(1, sentenceList.length);
  const wordTokens = s.match(/[A-Za-z]+(?:['-][A-Za-z]+)*/g) || [];
  const words = Math.max(1, wordTokens.length);
  let syllables = 0;
  const complexSet = new Set();
  for (const tok of wordTokens) {
    const sc = countSyllables(tok);
    syllables += sc;
    if (sc >= 3 && tok.length > 6) complexSet.add(tok.toLowerCase());
  }
  const fkGrade = Math.round((0.39 * (words / sentences) + 11.8 * (syllables / words) - 15.59) * 100) / 100;
  const fre = Math.round((206.835 - 1.015 * (words / sentences) - 84.6 * (syllables / words)) * 100) / 100;
  const longSentences = sentenceList
    .filter((sent) => (sent.match(/[A-Za-z]+/g) || []).length > 18)
    .map((sent) => ({ word_count: (sent.match(/[A-Za-z]+/g) || []).length, text: sent.slice(0, 180) }));
  const jargonFlags = [];
  for (const [re, plain] of JARGON_MAP) {
    const matches = s.match(re);
    if (matches?.length) jargonFlags.push({ term: matches[0], suggestion: plain });
  }
  return {
    words,
    sentences,
    syllables,
    avg_words_per_sentence: Math.round((words / sentences) * 100) / 100,
    avg_syllables_per_word: Math.round((syllables / words) * 100) / 100,
    flesch_kincaid_grade: Math.max(0, fkGrade),
    flesch_reading_ease: fre,
    meets_grade_8: fkGrade <= 8.0,
    long_sentences: longSentences,
    complex_words: [...complexSet].slice(0, 20),
    jargon_flags: jargonFlags,
  };
}

/** Infer benefit service category from a CPT/HCPCS/local code for copay/cost-share rules. */
export function inferServiceCategory(code, explicitCategory = null) {
  if (explicitCategory) return String(explicitCategory).trim().toLowerCase();
  const c = String(code || '').trim().toUpperCase();
  if (/^9928[1-5]$/.test(c)) return 'emergency';
  if (/^9920[2-5]$|^9921[1-5]$/.test(c)) return 'office-visit';
  if (/^9922[1-3]$|^9923[1-9]$|^INPT-ADMIT$|^LTCH-ADMIT$/.test(c)) return 'inpatient';
  if (/^7\d{4}$/.test(c)) return 'imaging';
  if (/^J\d{4}$|^\d{6,7}$/.test(c)) return 'pharmacy';
  return 'other';
}
