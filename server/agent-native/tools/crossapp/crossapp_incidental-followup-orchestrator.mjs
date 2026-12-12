// Closed-Loop Incidental Finding Follow-Up Planner & Executor
// Bridges PACS -> EHR Problems -> EHR Orders -> Insurance Prior Auth (solving the DiagnosticReport vs
// DocumentReference "Imaging report" attachment gap) -> Named-Owner Follow-up Task -> Plain-Language Portal Message.
import { randomUUID } from 'node:crypto';
import {
  assertSandboxWrite,
  decodeBase64Utf8,
  encodeBase64Utf8,
  extString,
  formatIcd10,
  normalizeCode,
  resolvePatient,
} from './_shared.mjs';

const REPORT_URLS = {
  technique: 'urn:hospital-desktop:report-technique',
  findings: 'urn:hospital-desktop:report-findings',
};

const JARGON_TERMS = [
  'aneurysm', 'ectasia', 'ectatic', 'angiogram', 'angiography', 'parenchyma', 'mediastinum',
  'mediastinal', 'sinuses of valsalva', 'cardiomegaly', 'hemodynamically', 'thromboembolism',
  'atelectasis', 'consolidation', 'lymphadenopathy', 'incidentaloma', 'surveillance', 'dissection',
];

function countSyllables(word) {
  const w = word.toLowerCase().replace(/[^a-z]/g, '');
  if (!w) return 0;
  if (w.length <= 3) return 1;
  const cleaned = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, '');
  const m = cleaned.match(/[aeiouy]{1,2}/g);
  return Math.max(1, m ? m.length : 1);
}

function analyzeReadability(text) {
  const clean = String(text || '').trim();
  const sentences = clean.split(/[.!?]+/).map((s) => s.trim()).filter(Boolean);
  const words = clean.split(/\s+/).map((w) => w.replace(/[^a-zA-Z0-9'-]/g, '')).filter(Boolean);
  const sCount = Math.max(1, sentences.length);
  const wCount = Math.max(1, words.length);
  const sylCount = words.reduce((n, w) => n + countSyllables(w), 0);
  const fkGrade = Math.round((0.39 * (wCount / sCount) + 11.8 * (sylCount / wCount) - 15.59) * 10) / 10;
  const lower = clean.toLowerCase();
  const jargonFound = JARGON_TERMS.filter((t) => lower.includes(t));
  return {
    word_count: wCount,
    sentence_count: sCount,
    flesch_kincaid_grade: fkGrade,
    plain_language_ok: fkGrade <= 9.5 && jargonFound.length <= 1,
    jargon_detected: jargonFound,
  };
}

function extractReportText(report) {
  const pf = (report.presentedForm || []).map((x) => decodeBase64Utf8(x.data)).filter(Boolean).join('\n\n').trim();
  if (pf) return pf;
  const tech = extString(report, REPORT_URLS.technique);
  const find = extString(report, REPORT_URLS.findings);
  const imp = report.conclusion || '';
  return [tech && `TECHNIQUE:\n${tech}`, find && `FINDINGS:\n${find}`, imp && `IMPRESSION:\n${imp}`].filter(Boolean).join('\n\n');
}

const _rawTools = [
  {
    name: 'crossapp_incidental_followup_plan',
    description:
      'Read-only cross-app pre-flight audit for closing the loop on an incidental imaging finding. Inspects PACS DiagnosticReports, EHR Conditions, ServiceRequests, signed DocumentReferences, Tasks, patient insurance coverage, Prior Authorization requirement (/api/ins/auth/need), and DTR policy criteria/questionnaire for a planned follow-up CPT code — explicitly highlighting cross-app gaps (such as a finalized DiagnosticReport that lacks a signed "Imaging report" DocumentReference required for PA attachment).',
    inputSchema: {
      type: 'object',
      properties: {
        mrn: { type: 'string', description: 'Patient MRN (e.g., "N931734").' },
        cpt_code: { type: 'string', description: 'Planned follow-up CPT/HCPCS code (e.g., "71275").' },
        diagnosis_code: { type: 'string', description: 'Optional planned ICD-10-CM diagnosis code (e.g., "I77.810" or "I71.2").' },
        setting: { type: 'string', description: 'Place of service code for PA check (default: "22" hospital outpatient).' },
        role: { type: 'string', description: 'Role header (default: "physician").' },
      },
      required: ['mrn', 'cpt_code'],
    },
    run: async (args, h) => {
      const role = args.role || 'physician';
      const pt = await resolvePatient(h, { mrn: args.mrn, role });
      const cpt = String(args.cpt_code).trim().toUpperCase();
      const dxNorm = args.diagnosis_code ? normalizeCode(args.diagnosis_code) : null;
      const setting = String(args.setting || '22');

      const [condB, drB, srB, docB, taskB, commB, cov, authQueue] = await Promise.all([
        h.fhir(`Condition?patient=${encodeURIComponent(pt.id)}&_count=500`, { role }),
        h.fhir(`DiagnosticReport?patient=${encodeURIComponent(pt.id)}&_count=200`, { role }),
        h.fhir(`ServiceRequest?patient=${encodeURIComponent(pt.id)}&_count=200`, { role }),
        h.fhir(`DocumentReference?patient=${encodeURIComponent(pt.id)}&_count=200`, { role }),
        h.fhir(`Task?patient=${encodeURIComponent(pt.id)}&_count=200`, { role }),
        h.fhir(`Communication?patient=${encodeURIComponent(pt.id)}&_count=200`, { role }),
        h.api(`/api/ins/coverage/${encodeURIComponent(pt.id)}`, { role }).catch(() => null),
        h.api(`/api/ins/auth?patient=${encodeURIComponent(pt.id)}`, { role }).catch(() => []),
      ]);

      const conditions = (condB.entry || []).map((e) => e.resource);
      const reports = (drB.entry || []).map((e) => e.resource);
      const orders = (srB.entry || []).map((e) => e.resource);
      const docs = (docB.entry || []).map((e) => e.resource);
      const tasks = (taskB.entry || []).map((e) => e.resource);
      const comms = (commB.entry || []).map((e) => e.resource);

      const finalReports = reports.filter((r) => ['final', 'amended', 'corrected', 'appended'].includes(r.status));
      const signedImagingDocs = docs.filter((d) => d.docStatus === 'final' && String(d.type?.text || d.description || '').toLowerCase().includes('imaging report'));

      const need = await h.api('/api/ins/auth/need', {
        method: 'POST',
        role,
        body: { patient: pt.id, services: [{ code: cpt }], setting },
      }).catch((e) => ({ error: e.message }));

      let questionnaire = null;
      if (need?.needed && need?.policy) {
        questionnaire = await h.api('/api/ins/auth/questionnaire', {
          method: 'POST',
          role,
          body: {
            patient: pt.id,
            services: [{ code: cpt }],
            diagnoses: dxNorm ? [dxNorm] : [],
            documents: signedImagingDocs.map((d) => d.id),
          },
        }).catch(() => null);
      }

      const gaps = [];
      if (!finalReports.length) gaps.push('No finalized radiology DiagnosticReport found on file yet.');
      if (finalReports.length && !signedImagingDocs.length && need?.policy?.requiredDocuments?.some((d) => /imaging report/i.test(d))) {
        gaps.push('CROSS-APP ATTACHMENT GAP: Finalized DiagnosticReport exists, but NO signed DocumentReference titled "Imaging report" exists. /api/ins/auth only attaches DocumentReferences and will auto-pend unless bridged.');
      }
      if (dxNorm && !conditions.some((c) => (c.code?.coding || []).some((k) => normalizeCode(k.code) === dxNorm))) {
        gaps.push(`Diagnosis ${formatIcd10(dxNorm)} is not yet documented on the patient's Problem List.`);
      }
      if (!orders.some((o) => o.status === 'active' && (o.code?.coding || []).some((k) => String(k.code).toUpperCase() === cpt))) {
        gaps.push(`No active ServiceRequest order for CPT ${cpt} exists yet.`);
      }

      return {
        branch: h.branch,
        patient: { mrn: pt.mrn, patient_id: pt.id },
        coverage: cov?.coverage?.[0] ? { plan: cov.coverage[0].plan, planName: cov.coverage[0].planName, memberId: cov.coverage[0].memberId, type: cov.coverage[0].type } : { selfPay: true },
        prior_auth_check: need,
        dtr_questionnaire: questionnaire,
        existing_state: {
          final_radiology_reports: finalReports.map((r) => ({ ref: `DiagnosticReport/${r.id}`, status: r.status, code: r.code?.text, issued: r.issued, conclusion: (r.conclusion || '').slice(0, 220) })),
          signed_imaging_document_references: signedImagingDocs.map((d) => ({ ref: `DocumentReference/${d.id}`, title: d.type?.text || d.description, docStatus: d.docStatus })),
          existing_matching_orders: orders.filter((o) => (o.code?.coding || []).some((k) => String(k.code).toUpperCase() === cpt)).map((o) => ({ ref: `ServiceRequest/${o.id}`, status: o.status })),
          existing_auths: (Array.isArray(authQueue) ? authQueue : []).map((a) => ({ id: a.id, status: a.status, services: a.services, authNumber: a.authNumber })),
          open_followup_tasks: tasks.filter((t) => ['requested', 'ready', 'accepted', 'in-progress'].includes(t.status)).map((t) => ({ ref: `Task/${t.id}`, owner: t.owner?.display || null, description: t.description })),
          patient_portal_messages: comms.length,
        },
        detected_gaps: gaps,
      };
    },
  },
  {
    name: 'crossapp_incidental_followup_execute',
    description:
      'Execute closed-loop follow-up steps for an incidental finding across EHR, Orders, Insurance Prior Authorization, Follow-Up Task Assignment, and Patient Portal Messaging in one auditable sandbox transaction (refuses writes on main). Uses role="physician" via the platform APIs, automatically bridges a finalized DiagnosticReport to a signed "Imaging report" DocumentReference for PA attachment if needed, never fabricates DTR policy answers, and includes a readability/jargon audit on the patient portal message.',
    inputSchema: {
      type: 'object',
      properties: {
        mrn: { type: 'string', description: 'Patient MRN (e.g., "N931734").' },
        diagnosis: {
          type: 'object',
          description: 'Optional diagnosis to add to Problem List.',
          properties: {
            icd10: { type: 'string', description: 'ICD-10-CM code (e.g., "I77.810" or "I71.2").' },
            display: { type: 'string', description: 'Human-readable diagnosis description (e.g., "Thoracic aortic ectasia").' },
          },
          required: ['icd10', 'display'],
        },
        order: {
          type: 'object',
          description: 'Optional follow-up imaging/procedure ServiceRequest to place.',
          properties: {
            cpt: { type: 'string', description: 'CPT/HCPCS code (e.g., "71275").' },
            display: { type: 'string', description: 'Order display name (e.g., "CT angiography, chest (surveillance)").' },
            reason: { type: 'string', description: 'Clinical indication/reason text.' },
            priority: { type: 'string', enum: ['routine', 'urgent', 'asap', 'stat'], description: 'Order priority (default: "routine").' },
          },
          required: ['cpt', 'display'],
        },
        prior_auth: {
          type: 'object',
          description: 'Optional prior authorization submission (automatically checks need and attaches finalized imaging report).',
          properties: {
            cpt: { type: 'string', description: 'CPT code (defaults to order.cpt).' },
            diagnoses: { type: 'array', items: { type: 'string' }, description: 'ICD-10-CM diagnosis codes (defaults to [diagnosis.icd10]).' },
            setting: { type: 'string', description: 'Place of service (default: "22").' },
            urgency: { type: 'string', enum: ['standard', 'expedited'], description: 'PA urgency (default: "standard").' },
            service_date: { type: 'string', description: 'Planned service date YYYY-MM-DD (optional).' },
            report_id: { type: 'string', description: 'Optional finalized DiagnosticReport ID to attach (bridged to signed "Imaging report" DocumentReference if needed).' },
            answers: { type: 'object', description: 'Explicit DTR policy questionnaire boolean answers (e.g., {"size": true, "interval": true}). Never fabricated if omitted.' },
            statement: { type: 'string', description: 'Optional clinical justification statement.' },
          },
        },
        followup_task: {
          type: 'object',
          description: 'Optional follow-up Task assigning a named owner.',
          properties: {
            owner: { type: 'string', description: 'Named owner responsible for follow-up (e.g., "Dr. Jordan Patel (Ordering Physician)" or "Cardiothoracic Follow-up Nurse Navigator").' },
            title: { type: 'string', description: 'Short task title.' },
            description: { type: 'string', description: 'Actionable follow-up instructions including target timeframe.' },
            due_date: { type: 'string', description: 'Optional due date ISO string.' },
          },
          required: ['owner', 'description'],
        },
        patient_message: {
          type: 'object',
          description: 'Optional plain-language message sent to the patient portal.',
          properties: {
            topic: { type: 'string', description: 'Plain-language subject line.' },
            body: { type: 'string', description: 'Plain-language message body.' },
          },
          required: ['topic', 'body'],
        },
        role: { type: 'string', description: 'Role header for clinical writes (default: "physician").' },
      },
      required: ['mrn'],
    },
    run: async (args, h) => {
      assertSandboxWrite(h, 'executing incidental finding follow-up workflow');
      const role = args.role || 'physician';
      const pt = await resolvePatient(h, { mrn: args.mrn, role });
      const patientRef = `Patient/${pt.id}`;
      const nowIso = new Date().toISOString();

      const out = {
        branch: h.branch,
        patient: { mrn: pt.mrn, patient_id: pt.id },
        diagnosis: null,
        order: null,
        prior_auth: null,
        followup_task: null,
        patient_message: null,
      };

      // 1. Add Condition (deduplicated)
      if (args.diagnosis) {
        const dotted = formatIcd10(args.diagnosis.icd10);
        const norm = normalizeCode(args.diagnosis.icd10);
        const condB = await h.fhir(`Condition?patient=${encodeURIComponent(pt.id)}&_count=200`, { role });
        const existing = (condB.entry || [])
          .map((e) => e.resource)
          .find((c) => (c.code?.coding || []).some((k) => normalizeCode(k.code) === norm));
        if (existing) {
          out.diagnosis = { action: 'existing', ref: `Condition/${existing.id}`, code: dotted, display: args.diagnosis.display };
        } else {
          const created = await h.fhir('Condition', {
            method: 'POST',
            role,
            body: {
              resourceType: 'Condition',
              clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active' }] },
              verificationStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status', code: 'confirmed' }] },
              category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-category', code: 'problem-list-item' }] }],
              code: {
                coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: dotted, display: args.diagnosis.display }],
                text: args.diagnosis.display,
              },
              subject: { reference: patientRef },
              recordedDate: nowIso,
            },
          });
          out.diagnosis = { action: 'created', ref: `Condition/${created.id}`, code: dotted, display: args.diagnosis.display };
        }
      }

      // 2. Place ServiceRequest order (deduplicated on active CPT)
      let orderRef = null;
      if (args.order) {
        const cpt = String(args.order.cpt).trim().toUpperCase();
        const srB = await h.fhir(`ServiceRequest?patient=${encodeURIComponent(pt.id)}&_count=200`, { role });
        const existing = (srB.entry || [])
          .map((e) => e.resource)
          .find((o) => o.status === 'active' && (o.code?.coding || []).some((k) => String(k.code).toUpperCase() === cpt));
        if (existing) {
          orderRef = `ServiceRequest/${existing.id}`;
          out.order = { action: 'existing', ref: orderRef, code: cpt, display: args.order.display, status: existing.status };
        } else {
          const created = await h.fhir('ServiceRequest', {
            method: 'POST',
            role,
            body: {
              resourceType: 'ServiceRequest',
              status: 'active',
              intent: 'order',
              priority: args.order.priority || 'routine',
              category: [{ coding: [{ system: 'urn:hospital-desktop:order-category', code: 'imaging', display: 'Imaging' }] }],
              code: {
                coding: [{ system: 'http://www.ama-assn.org/go/cpt', code: cpt, display: args.order.display }],
                text: args.order.display,
              },
              subject: { reference: patientRef },
              authoredOn: nowIso,
              requester: { display: `Ordering Physician (${role})` },
              ...(args.order.reason ? { reasonCode: [{ text: args.order.reason }] } : {}),
            },
          });
          orderRef = `ServiceRequest/${created.id}`;
          out.order = { action: 'created', ref: orderRef, code: cpt, display: args.order.display, status: created.status };
        }
      }

      // 3. Prior Authorization (with automatic DiagnosticReport -> DocumentReference "Imaging report" bridge)
      if (args.prior_auth) {
        const pa = args.prior_auth;
        const cpt = String(pa.cpt || args.order?.cpt || '').trim().toUpperCase();
        if (!cpt) throw new Error('prior_auth requires cpt (or order.cpt).');
        const diagnoses = (pa.diagnoses?.length ? pa.diagnoses : args.diagnosis ? [args.diagnosis.icd10] : []).map((d) => formatIcd10(d));
        const setting = String(pa.setting || '22');

        const need = await h.api('/api/ins/auth/need', {
          method: 'POST',
          role,
          body: { patient: pt.id, services: [{ code: cpt }], setting, serviceDate: pa.service_date },
        });

        if (!need.needed) {
          out.prior_auth = { needed: false, status: 'no-auth-needed', why: need.why || need.note || 'Not required' };
        } else {
          // Ensure a signed DocumentReference titled "Imaging report" exists for the finalized DiagnosticReport
          const docB = await h.fhir(`DocumentReference?patient=${encodeURIComponent(pt.id)}&_count=200`, { role });
          let imagingDoc = (docB.entry || [])
            .map((e) => e.resource)
            .find((d) => d.docStatus === 'final' && String(d.type?.text || d.description || '').toLowerCase().includes('imaging report'));

          let bridgedFromReport = null;
          if (!imagingDoc) {
            const drB = await h.fhir(`DiagnosticReport?patient=${encodeURIComponent(pt.id)}&_count=200`, { role });
            const allDr = (drB.entry || []).map((e) => e.resource);
            const targetDr = pa.report_id
              ? allDr.find((r) => r.id === String(pa.report_id).replace(/^DiagnosticReport\//, ''))
              : allDr.filter((r) => ['final', 'amended', 'corrected', 'appended'].includes(r.status)).sort((a, b) => String(b.issued || '').localeCompare(String(a.issued || '')))[0];
            if (targetDr) {
              const narrative = extractReportText(targetDr) || targetDr.conclusion || 'Finalized imaging report';
              const createdDoc = await h.fhir('DocumentReference', {
                method: 'POST',
                role,
                body: {
                  resourceType: 'DocumentReference',
                  status: 'current',
                  docStatus: 'preliminary',
                  type: { coding: [{ system: 'http://loinc.org', code: '18748-4', display: 'Diagnostic imaging study' }], text: `Imaging report — ${targetDr.code?.text || 'Radiology'}` },
                  subject: { reference: patientRef },
                  date: nowIso,
                  author: [{ display: `Bridged from DiagnosticReport/${targetDr.id}` }],
                  description: `Finalized Imaging report (DiagnosticReport/${targetDr.id})`,
                  content: [{ attachment: { contentType: 'text/plain', title: 'Imaging report', data: encodeBase64Utf8(narrative) } }],
                },
              });
              imagingDoc = await h.fhir(`DocumentReference/${createdDoc.id}/$transition`, { method: 'POST', role, body: { to: 'final' } });
              bridgedFromReport = `DiagnosticReport/${targetDr.id}`;
            }
          }

          const submitBody = {
            patient: pt.id,
            services: [{ code: cpt, units: 1 }],
            diagnoses,
            setting,
            urgency: pa.urgency || 'standard',
            kind: 'initial',
            ...(pa.service_date ? { serviceDate: pa.service_date } : {}),
            ...(orderRef ? { order: orderRef } : {}),
            documents: imagingDoc ? [imagingDoc.id] : [],
            ...(pa.answers ? { answers: pa.answers } : {}),
            ...(pa.statement ? { statement: pa.statement } : {}),
          };

          const submitted = await h.api('/api/ins/auth', { method: 'POST', role, body: submitBody });
          out.prior_auth = {
            needed: true,
            auth_id: submitted.id,
            status: submitted.status,
            auth_number: submitted.authNumber || null,
            plan: submitted.planName || need.planName,
            policy: need.policy ? { id: need.policy.id, version: need.policy.version, title: need.policy.title } : null,
            attached_document_ref: imagingDoc ? `DocumentReference/${imagingDoc.id}` : null,
            bridged_from_report: bridgedFromReport,
            decision_note: submitted.decisionNote || null,
            info_needed: submitted.infoNeeded || [],
            unmet_criteria: submitted.unmet || [],
          };
        }
      }

      // 4. Named-owner follow-up Task
      if (args.followup_task) {
        const ft = args.followup_task;
        const focusRef = orderRef || out.diagnosis?.ref || patientRef;
        const createdTask = await h.fhir('Task', {
          method: 'POST',
          role,
          body: {
            resourceType: 'Task',
            status: 'requested',
            intent: 'order',
            priority: 'routine',
            code: {
              coding: [{ system: 'urn:hospital-desktop:task', code: 'incidental-follow-up', display: 'Incidental finding follow-up' }],
              text: ft.title || 'Incidental finding follow-up',
            },
            description: ft.description,
            for: { reference: patientRef },
            focus: { reference: focusRef },
            authoredOn: nowIso,
            requester: { display: `Ordering Physician (${role})` },
            owner: { display: ft.owner },
            ...(ft.due_date ? { restriction: { period: { end: ft.due_date } } } : {}),
          },
        });
        out.followup_task = {
          action: 'created',
          ref: `Task/${createdTask.id}`,
          owner: ft.owner,
          status: createdTask.status,
          focus: focusRef,
        };
      }

      // 5. Plain-language patient portal Communication
      if (args.patient_message) {
        const pm = args.patient_message;
        const threadId = randomUUID();
        const readability = analyzeReadability(pm.body);
        const createdComm = await h.fhir('Communication', {
          method: 'POST',
          role,
          body: {
            resourceType: 'Communication',
            status: 'completed',
            identifier: [{ system: 'urn:hospital-desktop:thread', value: threadId }],
            subject: { reference: patientRef },
            recipient: [{ reference: patientRef }],
            sender: { display: 'Ordering Physician' },
            sent: nowIso,
            topic: { text: pm.topic },
            payload: [{ contentString: pm.body }],
          },
        });
        out.patient_message = {
          action: 'sent',
          ref: `Communication/${createdComm.id}`,
          topic: pm.topic,
          readability,
        };
      }

      return out;
    },
  },
];


const _KEEP_MAP = {"crossapp_incidental_followup_plan": "crossapp_incidental_followup_plan", "crossapp_incidental_followup_execute": "crossapp_incidental_followup_execute"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
