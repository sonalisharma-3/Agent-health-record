// clinical_care_note: Sandbox-safe, provenance-linked clinical note authoring, signing,
// and read-back verification via the platform's own FHIR DocumentReference API.
import { resolvePatient } from './_shared.mjs';

const NOTE_TYPE_MAP = {
  progress: { code: '11506-3', display: 'Progress note' },
  '11506-3': { code: '11506-3', display: 'Progress note' },
  hp: { code: '34117-2', display: 'History and physical' },
  '34117-2': { code: '34117-2', display: 'History and physical' },
  discharge: { code: '18842-5', display: 'Discharge summary' },
  '18842-5': { code: '18842-5', display: 'Discharge summary' },
  procedure: { code: '28570-0', display: 'Procedure note' },
  '28570-0': { code: '28570-0', display: 'Procedure note' },
  consult: { code: '11488-4', display: 'Consult note' },
  '11488-4': { code: '11488-4', display: 'Consult note' },
  ed: { code: '34111-5', display: 'Emergency department note' },
  '34111-5': { code: '34111-5', display: 'Emergency department note' },
  nursing: { code: '34746-8', display: 'Nursing note' },
  '34746-8': { code: '34746-8', display: 'Nursing note' },
};

const _rawTools = [
  {
    name: 'clinical_care_note',
    description:
      'Author, optionally sign (preliminary -> final), and read-back verify a structured clinical note (FHIR DocumentReference) to the care team with linked FHIR provenance references. Strictly refuses to write on the live "main" branch (sandbox branches only) and supports dry_run preview.',
    inputSchema: {
      type: 'object',
      properties: {
        mrn: { type: 'string', description: 'Patient MRN.' },
        patient_id: { type: 'string', description: 'Patient FHIR UUID.' },
        title: { type: 'string', description: 'Short clinical note title / description (e.g., "Cardiopulmonary Congestion & Diuretic Response Review").' },
        text: { type: 'string', description: 'Full clinical note body text (plain text).' },
        note_type: {
          type: 'string',
          description: 'Note type shorthand or LOINC code: progress (11506-3), nursing (34746-8), consult (11488-4), hp (34117-2), discharge (18842-5), procedure (28570-0), ed (34111-5). Defaults to nursing for nurse role, progress otherwise.',
        },
        encounter_id: { type: 'string', description: 'Optional FHIR Encounter ID to link in context.encounter.' },
        provenance_refs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of FHIR resource references cited in the note (e.g., ["ImagingStudy/...", "Observation/..."]), appended cleanly as a structured Provenance footer.',
        },
        author: { type: 'string', description: 'Optional author display name (defaults to caller role).' },
        sign: { type: 'boolean', description: 'Sign the note as final after creating preliminary draft (default true).' },
        dry_run: { type: 'boolean', description: 'If true, validate and preview the DocumentReference payload without writing to the record.' },
      },
      required: ['text'],
    },
    run: async (args, h) => {
      if (!h.branch || h.branch === 'main') {
        throw new Error('Refusing to write clinical note on "main" branch. Specify a sandbox branch (?branch=sandbox-...) to write.');
      }
      const bodyText = String(args.text || '').trim();
      if (bodyText.length < 10) throw new Error('Note text must be at least 10 characters.');

      const pt = await resolvePatient(h, { mrn: args.mrn, patient_id: args.patient_id });
      const role = h.role || 'physician';
      const defaultType = role === 'nurse' ? 'nursing' : 'progress';
      const typeSpec = NOTE_TYPE_MAP[String(args.note_type || defaultType).toLowerCase().trim()] || NOTE_TYPE_MAP[defaultType];

      const provRefs = Array.isArray(args.provenance_refs) ? args.provenance_refs.map((r) => String(r).trim()).filter(Boolean) : [];
      const fullText = provRefs.length
        ? `${bodyText}\n\n---\nReferenced Records (Provenance):\n${provRefs.map((r) => `- ${r}`).join('\n')}`
        : bodyText;

      const encRef = args.encounter_id
        ? (args.encounter_id.startsWith('Encounter/') ? args.encounter_id : `Encounter/${args.encounter_id}`)
        : null;

      const doc = {
        resourceType: 'DocumentReference',
        status: 'current',
        docStatus: 'preliminary',
        type: { coding: [{ system: 'http://loinc.org', code: typeSpec.code, display: typeSpec.display }] },
        subject: { reference: `Patient/${pt.id}` },
        date: new Date().toISOString(),
        author: [{ display: args.author ? String(args.author).trim() : `${role} (agent-native)` }],
        description: String(args.title || typeSpec.display).trim().slice(0, 160),
        ...(encRef ? { context: { encounter: [{ reference: encRef }] } } : {}),
        content: [{ attachment: { contentType: 'text/plain', data: Buffer.from(fullText, 'utf8').toString('base64') } }],
      };

      if (args.dry_run) {
        return {
          branch: h.branch,
          dry_run: true,
          mrn: pt.mrn,
          patient_id: pt.id,
          would_sign: args.sign !== false,
          preview_text: fullText,
          resource: doc,
        };
      }

      const created = await h.fhir('DocumentReference', { method: 'POST', body: doc, role });
      let finalDoc = created;
      let signed = false;
      let signError = null;
      if (args.sign !== false && created?.id) {
        try {
          finalDoc = await h.fhir(`DocumentReference/${created.id}/$transition`, { method: 'POST', body: { to: 'final' }, role });
          signed = finalDoc?.docStatus === 'final';
        } catch (err) {
          signError = err.message;
        }
      }

      // Read-back verification
      const verified = created?.id ? await h.fhir(`DocumentReference/${created.id}`, { role }) : finalDoc;
      return {
        branch: h.branch,
        written: true,
        verified: Boolean(verified?.id),
        mrn: pt.mrn,
        patient_id: pt.id,
        document_ref: `DocumentReference/${verified.id}`,
        doc_status: verified.docStatus,
        signed,
        sign_error: signError,
        title: verified.description,
        type: typeSpec,
        date_utc: verified.date,
        provenance_refs_attached: provRefs,
      };
    },
  },
];


const _KEEP_MAP = {"clinical_care_note": "clinical_care_note"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
