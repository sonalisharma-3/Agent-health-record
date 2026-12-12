// Write helpers for radiology work: draft / finalize a report and place an annotation by image fractions.
// Every write goes through the platform's own FHIR / PACS endpoints on the caller's branch (audited, visible in the
// PACS GUI, role-checked). Finalizing is never implicit: finalize must be passed explicitly.
import { studiesOf } from './_timeline2_helper.mjs';
const T_URL = 'urn:hospital-desktop:report-technique'; const F_URL = 'urn:hospital-desktop:report-findings'; const CRITICAL_URL = 'urn:hospital-desktop:critical-finding';
async function findStudy(h, { accession, study_id, mrn }) {
  const wl = await h.api('/api/pacs/worklist?queue=all&all=1', { role: 'radiologist' });
  const s = wl.rows.find((r) => (study_id && r.id === study_id) || (accession && r.accession === accession)) || (mrn && !accession && !study_id ? (await studiesOf(h, mrn)).filter((r) => r.status !== 'read').pop() : null);
  if (!s) throw new Error(`study not found (accession=${accession || ''} study_id=${study_id || ''} mrn=${mrn || ''})`); return s;
}
const _rawTools = [
  {
    name: 'imaging_save_report',
    description: 'Create or update the radiology report for one study (by accession, study_id, or mrn = its newest unread study) exactly as the PACS reporting screen does: technique, findings, impression, critical flag. Saves a preliminary draft; pass finalize:true to sign it final (status transition, audited). Refuses to touch an already-final report. Returns the DiagnosticReport id and status. Role: radiologist.',
    inputSchema: { type: 'object', properties: { accession: { type: 'string' }, study_id: { type: 'string' }, mrn: { type: 'string' }, technique: { type: 'string' }, findings: { type: 'string' }, impression: { type: 'string' }, critical: { type: 'boolean' }, finalize: { type: 'boolean' } }, required: ['impression'] },
    run: async (a, h) => {
      const s = await findStudy(h, a); const role = 'radiologist';
      const b = await h.fhir(`DiagnosticReport?subject=Patient/${s.patient.id}&_count=500`, { role });
      const rep = (b.entry || []).map((e) => e.resource).find((r) => (r.imagingStudy || []).some((x) => x.reference === `ImagingStudy/${s.id}`) && !(r.extension || []).some((e) => e.url === 'urn:hospital-desktop:addendum-of'));
      if (rep && rep.status !== 'preliminary') throw new Error(`report ${rep.id} is already ${rep.status}; use an addendum in the PACS screen`);
      const keep = (rep?.extension || []).filter((e) => ![T_URL, F_URL, CRITICAL_URL].includes(e.url));
      const doc = { ...(rep || { resourceType: 'DiagnosticReport', subject: { reference: `Patient/${s.patient.id}` }, code: { text: s.description }, imagingStudy: [{ reference: `ImagingStudy/${s.id}` }], effectiveDateTime: s.started || undefined }),
        status: 'preliminary', conclusion: a.impression, extension: [...keep, { url: T_URL, valueString: a.technique || '' }, { url: F_URL, valueString: a.findings || '' }, { url: CRITICAL_URL, valueBoolean: Boolean(a.critical) }] };
      let saved = rep ? await h.fhir(`DiagnosticReport/${rep.id}`, { role, method: 'PUT', body: doc }) : await h.fhir('DiagnosticReport', { role, method: 'POST', body: doc });
      if (a.finalize) saved = await h.fhir(`DiagnosticReport/${saved.id}/$transition`, { role, method: 'POST', body: { to: 'final' } });
      return { accession: s.accession, study_id: s.id, report_id: saved.id, status: saved.status || (a.finalize ? 'final' : 'preliminary'), branch: h.branch };
    },
  },
  {
    name: 'imaging_annotate',
    description: 'Place a saved annotation on an image the way the PACS viewer does. Give the point as FRACTIONS of image width/height (x,y from top-left, 0..1) - the tool reads Rows/Columns from the image and converts to pixels - or as pixel coordinates. kind: arrow (default, one point + label), length (two points, mm computed by viewer spacing if given via length_mm), ellipse/rectangle (two corner points). Identifies the image by accession (+ optional series_uid, frame). Returns the saved Observation id and the pixel coordinates used.',
    inputSchema: { type: 'object', properties: { accession: { type: 'string' }, study_id: { type: 'string' }, series_uid: { type: 'string' }, frame: { type: 'integer' }, kind: { type: 'string' }, label: { type: 'string' }, text: { type: 'string' }, points_fraction: { type: 'array', items: { type: 'array', items: { type: 'number' } } }, points_px: { type: 'array', items: { type: 'array', items: { type: 'number' } } }, length_mm: { type: 'number' } }, required: ['label'] },
    run: async (a, h) => {
      const s = await findStudy(h, a); const series = s.series.find((x) => x.uid === a.series_uid) || s.series[0];
      const inst = await h.api(`/dicom-web/studies/${s.studyUid}/series/${series.uid}/instances`, { role: 'radiologist' });
      const first = Array.isArray(inst) ? inst[0] : null; const rows = Number(first?.['00280010']?.Value?.[0]); const cols = Number(first?.['00280011']?.Value?.[0]);
      let pts = a.points_px;
      if (!pts && a.points_fraction) { if (!rows || !cols) throw new Error('image size unknown; pass points_px'); pts = a.points_fraction.map(([x, y]) => [x * cols, y * rows]); }
      if (!pts?.length) throw new Error('give points_fraction or points_px');
      const kind = a.kind || 'arrow'; if (pts.length === 1) pts = [pts[0], [pts[0][0] + 0.05 * (cols || 1000), pts[0][1] - 0.05 * (rows || 1000)]];
      const body = { kind, series: series.uid, frame: a.frame || 0, plane: 'axial', points: pts.map((p) => p.map((v) => Math.round(v * 10) / 10)), space: 'image', label: a.label, text: a.text || a.label, ...(a.length_mm != null ? { mm: a.length_mm } : {}) };
      const saved = await h.api(`/api/pacs/studies/${s.id}/annotations`, { method: 'POST', role: 'radiologist', body });
      return { saved, accession: s.accession, image_size: { columns: cols || null, rows: rows || null }, pixel_points: body.points, fraction_points: rows && cols ? body.points.map(([x, y]) => [x / cols, y / rows]) : null };
    },
  },
];


const _KEEP_MAP = {"imaging_save_report": "imaging_save_report", "imaging_annotate": "imaging_annotate"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
