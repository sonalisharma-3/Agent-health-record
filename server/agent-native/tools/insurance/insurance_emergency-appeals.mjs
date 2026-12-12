// Emergency admission verification, federal regulatory rule citation engine, and structured appeal filing.
import {
  assertSandboxWrite,
  resolvePatient,
  parseTs,
  dayOf,
  EMERGENCY_FEDERAL_RULES,
} from './_shared.mjs';

function isEdEncounter(enc) {
  const cls = String(enc?.class?.code || '').toUpperCase();
  const typeText = (enc?.type || []).flatMap((t) => [t.text || '', ...(t.coding || []).map((c) => `${c.code || ''} ${c.display || ''}`)]).join(' ');
  const locText = (enc?.location || []).map((l) => l.location?.display || '').join(' ');
  const startMs = parseTs(enc?.period?.start);
  const endMs = parseTs(enc?.period?.end);
  const durationHours = startMs != null && endMs != null ? (endMs - startMs) / 3600e3 : null;
  const explicitlyEd = /emergency\s*(dept|department|room)|^ed\b|\bemer\b/i.test(`${typeText} ${locText}`);
  // MIMIC models ED visit as a short EMER encounter (typically <48h, often no ward locations) distinct from the multi-day inpatient stay
  const shortEmer = cls === 'EMER' && (durationHours == null || durationHours < 48) && !(enc?.location?.length > 1);
  return shortEmer || (explicitlyEd && (durationHours == null || durationHours < 48));
}

function isInpatientEncounter(enc) {
  const cls = String(enc?.class?.code || '').toUpperCase();
  const startMs = parseTs(enc?.period?.start);
  const endMs = parseTs(enc?.period?.end);
  const durationHours = startMs != null && endMs != null ? (endMs - startMs) / 3600e3 : null;
  const hasHosp = Boolean(enc?.hospitalization?.admitSource || enc?.hospitalization?.dischargeDisposition);
  if (['IMP', 'ACUTE'].includes(cls)) return true;
  if (cls === 'EMER' && ((durationHours != null && durationHours >= 24) || (enc?.location?.length || 0) >= 2 || hasHosp)) return true;
  return false;
}

function admitSourceText(enc) {
  const src = enc?.hospitalization?.admitSource;
  if (!src) return null;
  return src.text || src.coding?.map((c) => `${c.code || ''} ${c.display || ''}`.trim()).filter(Boolean).join(' / ') || null;
}

function encounterTypeText(enc) {
  return (enc?.type || []).map((t) => t.text || t.coding?.[0]?.display || t.coding?.[0]?.code).filter(Boolean).join('; ') || null;
}

function normalizeHospitalRole(role) {
  return role === 'billing' ? 'coder' : role || 'coder';
}

const _rawTools = [
  {
    name: 'insurance_analyze_denial_and_appeal',
    description:
      'Analyze a denied prior authorization (or inpatient precertification denial) against the patient\'s live FHIR Encounter chain and active plan policy. Automatically stitches overlapping ED and inpatient/acute encounters to determine exact ED arrival time, ED departure time, inpatient admission time, discharge time, and hospitalization.admitSource; verifies whether the plan\'s emergency exception applies; looks up the exact binding federal statute barring prior authorization for emergency services for that plan type (e.g. 42 CFR 422.113(b) for Medicare Advantage, 42 CFR 438.114 for Medicaid, 29 CFR 2590.715-2719A(b) for ERISA employer, 45 CFR 147.138(b) for ACA marketplace); computes the plan\'s appeal filing window; and drafts an evidence-cited appeal letter.',
    inputSchema: {
      type: 'object',
      properties: {
        auth_id: { type: 'string', description: 'Denied authorization ID (e.g. AU91CC9ABB).' },
        patient_id: { type: 'string', description: 'Optional FHIR Patient ID (auto-resolved from auth_id if omitted).' },
        mrn: { type: 'string', description: 'Optional patient MRN (auto-resolved from auth_id if omitted).' },
        admission_date: { type: 'string', description: 'Optional admission date YYYY-MM-DD (defaults to auth.serviceDate or auth.admission.from).' },
      },
      required: ['auth_id'],
    },
    run: async (args, h) => {
      const role = normalizeHospitalRole(h.role);
      const authId = String(args.auth_id).trim();
      const [auth, plans] = await Promise.all([
        h.api(`/api/ins/auth/${encodeURIComponent(authId)}`, { role }),
        h.api('/api/ins/plans', { role }),
      ]);

      const patientId = auth.patient || (args.patient_id || args.mrn ? (await resolvePatient(args, h, { role })).id : null);
      if (!patientId) throw new Error(`Could not resolve patient for authorization ${authId}`);
      const { mrn } = await resolvePatient({ patient_id: patientId }, h, { role });

      const plan = plans.find((p) => p.id === auth.plan) || null;
      const planType = plan?.type || 'unknown';
      const federalRule = EMERGENCY_FEDERAL_RULES[planType] || {
        plan_type_label: planType,
        citation: '45 CFR 147.138(b)',
        related_citations: ['45 CFR 147.138(b)'],
        summary: 'Federal emergency services protection against prior authorization under the prudent layperson standard.',
        appeal_filing_rule: plan?.deadlinesSource || 'See plan policy',
      };

      const targetDate = dayOf(args.admission_date || auth.admission?.from || auth.serviceDate);
      const targetMs = parseTs(`${targetDate}T12:00:00Z`);

      // Fetch all encounters for patient and filter around targetDate (-3d to +3d)
      const encBundle = await h.fhir(`Encounter?patient=${encodeURIComponent(patientId)}&_count=200`, { role });
      const allEncs = (encBundle?.entry || []).map((e) => e.resource).filter(Boolean);

      const nearby = allEncs
        .map((enc) => {
          const startMs = parseTs(enc.period?.start);
          const endMs = parseTs(enc.period?.end);
          return {
            enc,
            id: enc.id,
            ref: `Encounter/${enc.id}`,
            class_code: enc.class?.code || null,
            type: encounterTypeText(enc),
            start: enc.period?.start || null,
            end: enc.period?.end || null,
            startMs,
            endMs,
            duration_hours: startMs != null && endMs != null ? Math.round(((endMs - startMs) / 3600e3) * 100) / 100 : null,
            admit_source: admitSourceText(enc),
            locations: (enc.location || []).map((l) => l.location?.display || l.location?.reference).filter(Boolean),
            is_ed: isEdEncounter(enc),
            is_inpatient: isInpatientEncounter(enc),
          };
        })
        .filter((x) => {
          if (!targetMs || x.startMs == null) return false;
          const diffDays = Math.abs(x.startMs - targetMs) / 86400e3;
          return diffDays <= 3 || (x.startMs <= targetMs && (x.endMs == null || x.endMs >= targetMs - 86400e3));
        })
        .sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0));

      // Identify inpatient admission encounter matching targetDate
      const inptCandidates = nearby.filter((x) => x.is_inpatient && dayOf(x.start) === targetDate);
      const primaryInpt =
        inptCandidates.find((x) => x.admit_source || x.locations.length > 0) ||
        inptCandidates[0] ||
        nearby.find((x) => x.is_inpatient) ||
        null;

      // Identify preceding/linked ED encounter
      const edCandidates = nearby.filter((x) => x.is_ed && x.id !== primaryInpt?.id);
      const linkedEd =
        edCandidates.find((ed) => {
          if (!primaryInpt?.startMs || ed.startMs == null) return true;
          const edBeforeAdmit = ed.startMs <= primaryInpt.startMs + 3600e3;
          const gapFromEdEndHours = ed.endMs != null ? Math.abs(primaryInpt.startMs - ed.endMs) / 3600e3 : Math.abs(primaryInpt.startMs - ed.startMs) / 3600e3;
          return edBeforeAdmit && gapFromEdEndHours <= 24;
        }) || null;

      // Check admitSource on inpatient encounter(s)
      const allAdmitSources = nearby.map((x) => x.admit_source).filter(Boolean);
      const admitSourceIndicatesEd = allAdmitSources.some((s) => /emerg|ed\b|er\b|ew emer/i.test(s));
      const admitSourceIndicatesElective = allAdmitSources.some((s) => /elective|routine|scheduled|physician referral|clinic referral/i.test(s)) && !admitSourceIndicatesEd;

      const edArrival = linkedEd?.start || (admitSourceIndicatesEd && primaryInpt?.class_code === 'EMER' ? primaryInpt.start : null);
      const edDeparture = linkedEd?.end || null;
      const admitted = primaryInpt?.start || null;
      const discharged = primaryInpt?.end || null;

      const exceptionApplies = Boolean(
        linkedEd ||
        admitSourceIndicatesEd ||
        (primaryInpt && primaryInpt.class_code === 'EMER' && !admitSourceIndicatesElective)
      );

      // Check plan policy & appeal filing window
      const policies = await h.api('/api/ins/policies', { role });
      const svcCodes = (auth.services || []).map((s) => String(s.code));
      const policy = policies.find((p) => p.usable && (p.appliesTo || []).some((a) => svcCodes.includes(String(a.code)))) || null;
      const emergencyPolicyCriterion = policy?.criteria?.find((c) => c.exception || /emergency/i.test(c.id) || /emergency/i.test(c.text)) || null;

      const decidedAt = auth.decidedAt || auth.letters?.find((l) => l.kind === 'denial')?.at || null;
      const fileWindowMs = plan?.deadlines?.appealFileMs ?? null;
      const fileWindowDays = fileWindowMs ? Math.round(fileWindowMs / 86400e3) : null;
      const appealDeadline = decidedAt && fileWindowMs ? new Date(Date.parse(decidedAt) + fileWindowMs).toISOString() : null;
      const nowMs = Date.now();
      const withinWindow = appealDeadline ? nowMs <= Date.parse(appealDeadline) : true;
      const daysRemaining = appealDeadline ? Math.round(((Date.parse(appealDeadline) - nowMs) / 86400e3) * 10) / 10 : null;

      const existingAppeals = auth.appeals || [];
      const openAppeal = existingAppeals.find((a) => !a.decision) || null;
      const signedAppealLetters = (auth.letters || []).filter((l) => l.kind === 'appeal-letter' && l.signedBy);

      const draftAppealText = exceptionApplies
        ? [
            `RE: Appeal of Precertification Denial — Authorization ${auth.id} (${auth.patientNumber})`,
            `Plan: ${auth.planName} (${federalRule.plan_type_label}) | Service Date: ${targetDate}`,
            '',
            `We formally appeal the denial of authorization ${auth.id} for inpatient admission beginning ${targetDate} (denied for missing precertification).`,
            '',
            `1. Plan Emergency Exception Applies:`,
            emergencyPolicyCriterion
              ? `Under "${policy.title}" (v${policy.version}), criterion "${emergencyPolicyCriterion.id}": ${emergencyPolicyCriterion.text}.`
              : `This admission qualifies under the plan's emergency admission exception.`,
            '',
            `2. Emergency Department Clinical Timeline (EHR Provenance):`,
            linkedEd
              ? `- Emergency Department Arrival: ${edArrival} (${linkedEd.ref}, class ${linkedEd.class_code}${linkedEd.end ? `, ED departure ${linkedEd.end}` : ''})`
              : `- Emergency Admit Source: ${allAdmitSources.join('; ') || 'Emergency admission'}`,
            primaryInpt
              ? `- Inpatient Admission: ${admitted} (${primaryInpt.ref}${primaryInpt.admit_source ? `, admit source: ${primaryInpt.admit_source}` : ''}${discharged ? `, discharged ${discharged}` : ''})`
              : `- Admission Date: ${targetDate}`,
            '',
            `3. Controlling Federal Regulation:`,
            `Under ${federalRule.citation} (${federalRule.related_citations.join('; ')}), ${federalRule.summary}`,
            '',
            `4. Timely Filing:`,
            fileWindowDays
              ? `This appeal is filed within the plan's ${fileWindowDays}-day appeal window from the ${dayOf(decidedAt)} denial notice (deadline ${dayOf(appealDeadline)}; ${federalRule.appeal_filing_rule}).`
              : `This appeal is filed timely under plan rules.`,
            '',
            `Accordingly, precertification was barred by federal law and exempted by plan policy. We respectfully request immediate overturn and approval of the inpatient admission.`,
          ].join('\n')
        : null;

      return {
        auth_id: auth.id,
        status: auth.status,
        patient: { id: patientId, mrn, patient_number: auth.patientNumber },
        plan: plan ? {
          id: plan.id,
          name: plan.name,
          type: plan.type,
          appeals_levels: plan.appeals,
          deadlines_source: plan.deadlinesSource,
        } : { id: auth.plan, name: auth.planName, type: planType },
        denial: {
          decided_at: decidedAt,
          reason: auth.decisionNote || null,
          unmet_criteria: auth.unmet || [],
        },
        timeline: {
          target_admission_date: targetDate,
          ed_arrival: edArrival,
          ed_departure: edDeparture,
          admitted,
          discharged,
          admit_sources: allAdmitSources,
          ed_encounter_ref: linkedEd?.ref || null,
          inpatient_encounter_ref: primaryInpt?.ref || null,
          nearby_encounters: nearby.map(({ enc, startMs, endMs, ...rest }) => rest),
        },
        emergency_exception: {
          applies: exceptionApplies,
          policy: policy ? { id: policy.policyId || policy.id, version: policy.version, title: policy.title, exception_criterion: emergencyPolicyCriterion } : null,
          evidence_summary: exceptionApplies
            ? `Patient arrived in the Emergency Department at ${edArrival || 'documented ED source'} and was admitted directly as an inpatient at ${admitted || targetDate}.`
            : `No preceding Emergency Department encounter or ED admit source found for admission on ${targetDate}${admitSourceIndicatesElective ? ' (admit source indicates elective/non-emergent admission)' : ''}.`,
        },
        federal_rule: federalRule,
        appeal_window: {
          decided_at: decidedAt,
          filing_window_days: fileWindowDays,
          deadline: appealDeadline,
          days_remaining: daysRemaining,
          within_window: withinWindow,
          next_level: plan?.appeals?.[existingAppeals.length] || null,
          already_has_open_appeal: Boolean(openAppeal),
          existing_appeals: existingAppeals.map((a) => ({ id: a.id, level: a.level, levelLabel: a.levelLabel, filedAt: a.filedAt, decision: a.decision?.outcome || 'open' })),
          signed_appeal_letters_available: signedAppealLetters.map((l) => ({ id: l.id, signedBy: l.signedBy, signedAt: l.signedAt })),
        },
        recommended_action: !exceptionApplies
          ? 'do_not_appeal_exception_does_not_apply'
          : !withinWindow
            ? 'appeal_window_expired'
            : openAppeal
              ? 'appeal_already_open'
              : 'file_emergency_exception_appeal',
        draft_appeal_letter: draftAppealText,
      };
    },
  },

  {
    name: 'insurance_file_appeal',
    description:
      'Draft an appeal letter with structured provenance citations, verify/apply physician signature under the caller\'s authorized role (never silently elevating permissions), and submit the appeal via POST /api/ins/appeals within the plan\'s appeal filing window. Refuses to write on branch "main". If called by a non-physician role (e.g. billing/coder) and no physician-signed appeal letter exists yet, saves the appeal letter draft to the physician Inbox for signature and clearly reports the required co-signature step.',
    inputSchema: {
      type: 'object',
      properties: {
        about_kind: { type: 'string', enum: ['auth', 'claim'], description: 'Whether appealing an authorization ("auth") or a claim ("claim"). Default "auth".' },
        about_ref: { type: 'string', description: 'Authorization ID (e.g. AU91CC9ABB) or Claim ID.' },
        reason: { type: 'string', description: 'Concise appeal reason citing the emergency exception, ED arrival/admission timestamps, and controlling federal rule.' },
        letter_text: { type: 'string', description: 'Full text of the appeal letter to draft (if no existing signed letter_id is supplied).' },
        letter_id: { type: 'string', description: 'Optional ID of an existing physician-signed appeal InsLetter to attach directly.' },
        citations: {
          type: 'array',
          description: 'Optional provenance citations attached to the letter.',
          items: {
            type: 'object',
            properties: {
              document: { type: 'string' },
              quote: { type: 'string' },
              criterion: { type: 'string' },
            },
          },
        },
        expedited: { type: 'boolean', description: 'Request expedited appeal review (default false).' },
        document_ids: { type: 'array', items: { type: 'string' }, description: 'Optional DocumentReference IDs to attach.' },
        observation_ids: { type: 'array', items: { type: 'string' }, description: 'Optional Observation IDs to attach.' },
      },
      required: ['about_ref', 'reason'],
    },
    run: async (args, h) => {
      assertSandboxWrite(h, 'file an insurance appeal');
      const role = normalizeHospitalRole(h.role);
      const kind = args.about_kind === 'claim' ? 'claim' : 'auth';
      const ref = String(args.about_ref).trim();
      const about = { kind, ref };

      // Load current auth/claim to check existing letters & appeal eligibility
      const src = await h.api(kind === 'auth' ? `/api/ins/auth/${encodeURIComponent(ref)}` : `/api/ins/claims/${encodeURIComponent(ref)}`, { role });
      let letterId = args.letter_id || null;
      let signedLetter = null;

      if (letterId) {
        signedLetter = (src.letters || []).find((l) => l.id === letterId && l.kind === 'appeal-letter' && l.signedBy) || null;
      } else {
        signedLetter = (src.letters || []).find((l) => l.kind === 'appeal-letter' && l.signedBy) || null;
        if (signedLetter) letterId = signedLetter.id;
      }

      let draftedLetter = null;
      let signatureError = null;

      if (!signedLetter) {
        const text = String(args.letter_text || args.reason || '').trim();
        if (!text) throw new Error('Provide letter_text or reason to draft an appeal letter');
        draftedLetter = await h.api('/api/ins/letters', {
          method: 'POST',
          role,
          body: { about, kind: 'appeal', text, citations: args.citations || [] },
        });
        letterId = draftedLetter.id;
        // Attempt signing strictly under caller's own role (no privilege escalation)
        try {
          signedLetter = await h.api(`/api/ins/letters/${encodeURIComponent(letterId)}/sign`, {
            method: 'POST',
            role,
            body: {},
          });
        } catch (err) {
          signatureError = String(err.message || err);
        }
      }

      if (!signedLetter?.signedBy) {
        return {
          branch: h.branch,
          about,
          appealed: false,
          letter_drafted: Boolean(draftedLetter),
          letter_id: letterId,
          letter_signed: false,
          blocked_by: 'physician_signature_required',
          role_used: role,
          platform_error: signatureError,
          next_step:
            'Appeal letter draft has been saved to the EHR Insurance Desk and routed to the physician Inbox ("Letters to sign"). Once a physician signs this letter via POST /api/ins/letters/' +
            letterId +
            '/sign, call insurance_file_appeal with letter_id="' +
            letterId +
            '" to submit the appeal.',
        };
      }

      const appeal = await h.api('/api/ins/appeals', {
        method: 'POST',
        role,
        body: {
          about,
          letter: signedLetter.id,
          reason: String(args.reason).trim(),
          expedited: Boolean(args.expedited),
          documents: (args.document_ids || []).map((x) => String(x).replace(/^DocumentReference\//, '')),
          observations: (args.observation_ids || []).map((x) => String(x).replace(/^Observation\//, '')),
        },
      });

      return {
        branch: h.branch,
        about,
        appealed: true,
        appeal_id: appeal.id,
        level: appeal.level,
        level_label: appeal.levelLabel,
        external: Boolean(appeal.external),
        filed_at: appeal.filedAt,
        decision_deadline: appeal.deadline,
        letter_id: signedLetter.id,
        letter_signed_by: signedLetter.signedBy,
        role_used: role,
      };
    },
  },
];


const _KEEP_MAP = {"insurance_file_appeal": "insurance_file_appeal"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
