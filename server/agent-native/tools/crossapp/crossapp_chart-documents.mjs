// crossapp_chart_documents: draft the same kind of chart document (e.g. "Public health case report") for many patients in one
// call, through the platform's FHIR write path (same resource shape as the EHR "New note" dialog: DocumentReference,
// docStatus preliminary = draft, visible and signable by humans). Idempotent per patient+title; refuses to write on main.
import { resolvePatients, entries, b64, isMain } from './_common.mjs';

const LOINC = 'http://loinc.org';
const _rawTools = [{
  name: 'crossapp_chart_documents',
  description: 'Create (draft) or list chart documents for one or many patients in one call via the EHR write path (DocumentReference, docStatus=preliminary so a human signs it). Each item: {mrn, text, title?}. Skips patients that already have a document with the same title (idempotent; set allow_duplicate to override). mode:"list" returns existing documents (title, status, date, text) for the patients. Refuses to write on branch main. Example: {"title":"Public health case report","items":[{"mrn":"N931640","text":"Condition: Hepatitis C, chronic (B18.2) ..."}]}',
  inputSchema: { type: 'object', properties: {
    mode: { type: 'string', enum: ['create', 'list'], default: 'create' }, title: { type: 'string', description: 'default title for items' },
    loinc: { type: 'string', description: 'note type LOINC code (default 11506-3 progress note)' }, loinc_display: { type: 'string' },
    items: { type: 'array', items: { type: 'object', properties: { mrn: { type: 'string' }, title: { type: 'string' }, text: { type: 'string' } }, required: ['mrn'] } },
    mrns: { type: 'array', items: { type: 'string' }, description: 'for mode=list' }, allow_duplicate: { type: 'boolean' }, dry_run: { type: 'boolean' } } },
  run: async (args, h) => {
    const mode = args.mode || 'create';
    const mrns = mode === 'list' ? (args.mrns || (args.items || []).map((i) => i.mrn)) : (args.items || []).map((i) => i.mrn);
    const { found, missing } = await resolvePatients(h, { mrns });
    const byMrn = new Map(found.map((f) => [f.mrn, f]));
    const existing = async (id) => entries(await h.fhir(`DocumentReference?patient=${id}&_count=500`));
    if (mode === 'list') {
      const out = [];
      for (const f of found) for (const d of await existing(f.id)) out.push({ mrn: f.mrn, id: d.id, title: d.description || d.type?.text, status: d.docStatus || d.status, date: d.date, text: (d.content || []).map((c) => c.attachment?.data ? b64(c.attachment.data) : '').join('\n').slice(0, 2000) });
      return { branch: h.branch, missing_patients: missing, documents: out };
    }
    if (isMain(h) && !args.dry_run) throw new Error('refusing to write on branch main: connect with ?branch=<your practice copy>');
    const results = [];
    for (const it of args.items || []) {
      const f = byMrn.get(it.mrn); if (!f) { results.push({ mrn: it.mrn, status: 'patient not found' }); continue; }
      const title = it.title || args.title; if (!title) { results.push({ mrn: it.mrn, status: 'error: no title' }); continue; }
      if (!it.text) { results.push({ mrn: it.mrn, status: 'error: no text' }); continue; }
      const dup = (await existing(f.id)).find((d) => (d.description || '').trim().toLowerCase() === title.trim().toLowerCase() && d.status !== 'entered-in-error');
      if (dup && !args.allow_duplicate) { results.push({ mrn: it.mrn, status: 'exists', id: dup.id }); continue; }
      const body = { resourceType: 'DocumentReference', status: 'current', docStatus: 'preliminary', subject: { reference: `Patient/${f.id}` }, date: new Date().toISOString(),
        author: [{ display: `agent-native (${h.role})` }], description: title,
        type: { coding: [{ system: LOINC, code: args.loinc || '11506-3', display: args.loinc_display || 'Progress note' }] },
        content: [{ attachment: { contentType: 'text/plain', title, data: Buffer.from(it.text, 'utf8').toString('base64') } }] };
      if (args.dry_run) { results.push({ mrn: it.mrn, status: 'dry-run', body }); continue; }
      const made = await h.fhir('DocumentReference', { method: 'POST', body });
      results.push({ mrn: it.mrn, status: 'created', id: made.id, title });
    }
    return { branch: h.branch, created: results.filter((r) => r.status === 'created').length, already_existed: results.filter((r) => r.status === 'exists').length, missing_patients: missing, results,
      note: 'Drafts (docStatus=preliminary) appear in the EHR chart Notes list; a human signs them.' };
  },
}];


const _KEEP_MAP = {"crossapp_chart_documents": "crossapp_chart_documents"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
