// Imaging agent-native tools. Everything reaches the record through the platform's own HTTP APIs (h.api / fetch to h.base),
// so branches, roles and audit apply exactly as for the human PACS. Nothing here is patient- or task-specific.
import { parse as parseDicom, pixels, toRGBA, autoWindow, WINDOW_PRESETS } from '../../../../packages/dicom/src/dicom.js';
import { encodeJpeg, decodeJpeg } from '../../../lib/jpeg.mjs';
import { detectTissue } from '../../../lib/slide-analysis.mjs';

const b64 = (s) => { try { return Buffer.from(s, 'base64').toString('utf8'); } catch { return ''; } };
const accessionOf = (s) => (s.identifier || []).map((i) => i.value).find((v) => v && !/^urn:/.test(v) && !/^N\d+$/.test(v)) || null;
const studyUidOf = (s) => ((s.identifier || []).map((i) => i.value).find((v) => /^urn:oid:/.test(v)) || '').replace('urn:oid:', '');

async function patientByMrn(h, mrn) {
  const b = await h.fhir(`Patient?identifier=${encodeURIComponent(mrn)}`);
  const p = b.entry?.[0]?.resource; if (!p) throw new Error(`no patient with MRN ${mrn}`); return p;
}
async function studiesOf(h, patientId) {
  const b = await h.fhir(`ImagingStudy?patient=${patientId}&_count=500`);
  return (b.entry || []).map((e) => e.resource).sort((a, c) => String(a.started || '').localeCompare(String(c.started || '')));
}
async function reportsOf(h, patientId) { const b = await h.fhir(`DiagnosticReport?patient=${patientId}&_count=500`); return (b.entry || []).map((e) => e.resource); }
const ext = (r, url) => (r.extension || []).find((e) => e.url === url)?.valueString || null;
const reportText = (r) => ({ id: r.id, status: r.status, issued: r.issued || null, technique: ext(r, 'urn:hospital-desktop:report-technique'), findings: ext(r, 'urn:hospital-desktop:report-findings'), impression: r.conclusion || null, fullText: r.presentedForm?.[0]?.data ? b64(r.presentedForm[0].data) : null, addendumOf: ext(r, 'urn:hospital-desktop:addendum-of') });

/** Resolve {accession | study_id | mrn} to one ImagingStudy (and the patient's whole study list). */
async function resolveStudy(h, args) {
  if (args.study_id) { const s = await h.fhir(`ImagingStudy/${args.study_id}`); const pid = s.subject.reference.split('/')[1]; return { study: s, all: await studiesOf(h, pid), patientId: pid }; }
  if (args.accession) { const b = await h.fhir(`ImagingStudy?identifier=${encodeURIComponent(args.accession)}&_count=5`); let s = (b.entry || []).map((e) => e.resource).find((x) => accessionOf(x) === args.accession);
    if (!s && args.mrn) { const p = await patientByMrn(h, args.mrn); s = (await studiesOf(h, p.id)).find((x) => accessionOf(x) === args.accession); }
    if (!s) throw new Error(`no study with accession ${args.accession}`); const pid = s.subject.reference.split('/')[1]; return { study: s, all: await studiesOf(h, pid), patientId: pid }; }
  if (args.mrn) { const p = await patientByMrn(h, args.mrn); const all = await studiesOf(h, p.id); const s = all.filter((x) => !args.modality || (x.modality || []).some((m) => m.code === args.modality)).at(-1); if (!s) throw new Error('patient has no studies'); return { study: s, all, patientId: p.id }; }
  throw new Error('give accession, study_id or mrn');
}

// Vocabulary used by the structured extraction of prior reports: mentions are returned WITH the sentence, so the agent can verify.
const FINDING_TERMS = { nodule_or_mass: /\b(nodul\w*|mass(es)?|lesion)\b/i, consolidation_or_opacity: /\b(consolidat\w*|opacit\w*|opacification|infiltrat\w*|pneumonia|airspace)\b/i, atelectasis: /\b(atelecta\w*|collapse|volume loss)\b/i, pleural_effusion: /\b(effusion|pleural fluid)\b/i, pneumothorax: /\bpneumothora\w*/i, pulmonary_edema: /\b(edema|oedema|vascular congestion|interstitial)\b/i, cardiomegaly: /\b(cardiomegaly|cardiac silhouette|heart size|enlarged heart)\b/i, hilar_or_mediastinal_abnormality: /\b(hilar|hilum|hila|mediastin\w*|lymphadenopathy)\b/i, fracture: /\bfractur\w*/i };
const DEVICE_TERMS = { endotracheal_tube: /\b(endotracheal|ET tube|ETT)\b/i, tracheostomy: /\btrach\w*/i, central_venous_catheter: /\b(central venous|CVC|central line|internal jugular|subclavian|IJ)\b/i, picc: /\bPICC\b/i, port: /\bport(-a-cath|acath)?\b/i, swan_ganz: /\b(swan[- ]ganz|pulmonary artery catheter|PA catheter)\b/i, chest_tube: /\b(chest tube|pleural (drain|catheter)|pigtail|thoracostomy)\b/i, enteric_tube: /\b(nasogastric|orogastric|NG tube|OG tube|enteric|feeding tube|dobbhoff|dobhoff)\b/i, pacemaker_or_icd: /\b(pacemaker|pacer|ICD|defibrillator|leads?)\b/i, sternotomy_wires: /\bsternotomy\b/i, surgical_clips: /\b(clips?|cholecystectomy)\b/i };
const SIDE = /\b(right|left|bilateral|bibasilar|bilaterally)\b/i; const CHANGE = /\b(new|increased|increasing|worsen\w*|improv\w*|decreas\w*|resolved|unchanged|stable|similar|no change|removed|repositioned|advanced|retracted|withdrawn)\b/ig;
const sentences = (t) => String(t || '').replace(/\s+/g, ' ').split(/(?<=[.;])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
function extract(text) {
  const out = { findings: [], devices: [], negations: [] };
  for (const s of sentences(text)) {
    const neg = /\b(no(?! (change|significant change|interval change))|without|absent|negative for|free of|clear of|resolved)\b/i.test(s) && !/\bno (longer|change)/i.test(s);
    for (const [k, re] of Object.entries(FINDING_TERMS)) if (re.test(s)) (neg ? out.negations : out.findings).push({ category: k, side: (s.match(SIDE) || [''])[0].toLowerCase() || null, change: [...new Set((s.match(CHANGE) || []).map((c) => c.toLowerCase()))], sentence: s });
    for (const [k, re] of Object.entries(DEVICE_TERMS)) if (re.test(s)) out.devices.push({ device: k, side: (s.match(SIDE) || [''])[0].toLowerCase() || null, change: [...new Set((s.match(CHANGE) || []).map((c) => c.toLowerCase()))], removed: /\b(removed|no longer|has been withdrawn)\b/i.test(s), sentence: s });
  }
  return out;
}

async function fetchDicom(h, study, seriesUid, sopUid) {
  const u = new URL('/dicom-web/wado', h.base); u.searchParams.set('studyUID', studyUidOf(study)); u.searchParams.set('seriesUID', seriesUid); u.searchParams.set('objectUID', sopUid); if (h.branch !== 'main') u.searchParams.set('_branch', h.branch);
  const r = await fetch(u, { headers: { 'X-Role': h.role, 'X-User-Id': `agent-native:${h.role}`, 'Accept-Encoding': 'identity' } }); if (!r.ok) throw new Error(`wado ${r.status}`);
  return parseDicom(new Uint8Array(await r.arrayBuffer()));
}
/** pixels() plus JPEG-baseline support (the archive stores many radiographs compressed; the GUI decodes them in the browser). */
function pixelsAny(file) {
  try { return pixels(file); } catch (e) {
    const raw = file.get('PixelData'); if (!raw?.encapsulated) throw e;
    const j = decodeJpeg(raw.fragments[0]); const n = j.width * j.height; const g = new Uint16Array(n);
    for (let i = 0; i < n; i += 1) g[i] = j.channels === 3 ? Math.round((j.data[i * 3] + j.data[i * 3 + 1] + j.data[i * 3 + 2]) / 3) : j.data[i];
    const spacing = file.nums('PixelSpacing').length === 2 ? file.nums('PixelSpacing') : file.nums('ImagerPixelSpacing').length === 2 ? file.nums('ImagerPixelSpacing') : null;
    return { rows: j.height, columns: j.width, samples: 1, bitsAllocated: 8, bitsStored: 8, signed: false, frames: 1, frame: () => g, photometric: file.str('PhotometricInterpretation') || 'MONOCHROME2', slope: 1, intercept: 0, rowSpacing: spacing?.[0] ?? null, columnSpacing: spacing?.[1] ?? null, windowCenter: null, windowWidth: null, decoded: 'jpeg-baseline' };
  }
}
function pickInstance(study, args) {
  const series = args.series_uid ? study.series.find((s) => s.uid === args.series_uid) : [...study.series].sort((a, b) => (b.instance?.length || 0) - (a.instance?.length || 0))[0];
  if (!series) throw new Error('series not found');
  const list = [...(series.instance || [])].sort((a, b) => (Number(a.number) || 0) - (Number(b.number) || 0));
  let idx = args.instance_index != null ? Number(args.instance_index) : Math.floor((list.length - 1) / 2);
  if (args.sop_uid) idx = list.findIndex((i) => i.uid === args.sop_uid);
  if (idx < 0 || idx >= list.length) throw new Error(`instance_index out of range 0..${list.length - 1}`);
  return { series, list, idx, inst: list[idx] };
}
function geometry(file, info) {
  const ipp = file.nums('ImagePositionPatient'); const iop = file.nums('ImageOrientationPatient');
  return { instanceNumber: file.num('InstanceNumber'), sliceLocation: file.num('SliceLocation'), imagePositionPatient: ipp.length === 3 ? ipp : null, slicePositionMm: ipp.length === 3 ? ipp[2] : file.num('SliceLocation'), sliceThicknessMm: file.num('SliceThickness'), rows: info.rows, columns: info.columns, pixelSpacingMm: info.rowSpacing ? [info.rowSpacing, info.columnSpacing] : null, viewPosition: file.str('ViewPosition') || null, bodyPart: file.str('BodyPartExamined') || null, photometric: info.photometric, orientation: iop.length === 6 ? iop : null, modality: file.str('Modality') };
}

const _rawTools = [
  {
    name: 'imaging_patient_timeline',
    description: 'All imaging studies of a patient (by MRN) in time order with accession, description, report status, the FULL prior report text (technique/findings/impression/narrative, decoded), a structured extraction of abnormalities and devices mentioned per report (with the exact sentence as provenance), existing viewer annotations, and which studies are unreported. Removes opening 17 films one by one. Optional modality filter (DX, CR, CT, SM).',
    inputSchema: { type: 'object', properties: { mrn: { type: 'string' }, modality: { type: 'string' }, include_text: { type: 'boolean', description: 'include full report text (default true)' } }, required: ['mrn'] },
    run: async (a, h) => {
      const p = await patientByMrn(h, a.mrn); const [studies, reports] = await Promise.all([studiesOf(h, p.id), reportsOf(h, p.id)]);
      const rows = [];
      for (const s of studies.filter((x) => !a.modality || (x.modality || []).some((m) => m.code === a.modality))) {
        const reps = reports.filter((r) => (r.imagingStudy || []).some((x) => x.reference === `ImagingStudy/${s.id}`)).map(reportText);
        let annotations = []; try { annotations = (await h.api(`/api/pacs/studies/${s.id}/annotations`)).annotations; } catch { annotations = 'not available'; }
        const text = reps.map((r) => [r.technique, r.findings, r.impression, r.fullText].filter(Boolean).join('\n')).join('\n');
        rows.push({ studyId: s.id, accession: accessionOf(s), started: s.started, modality: (s.modality || []).map((m) => m.code), description: s.description, series: (s.series || []).map((x) => ({ uid: x.uid, number: x.number, instances: x.instance?.length || 0 })), reported: reps.some((r) => r.status !== 'entered-in-error'), reports: a.include_text === false ? reps.map(({ fullText, ...r }) => r) : reps, extracted: reps.length ? extract(text) : { note: 'NO REPORT: nothing documented for this film; absence of a mention is not a negative' }, annotations });
      }
      for (let i = 0; i < rows.length; i += 1) rows[i].priorAccession = rows[i - 1]?.accession || null;
      return { patient: { id: p.id, mrn: a.mrn, birthDate: p.birthDate, gender: p.gender }, count: rows.length, unreported: rows.filter((r) => !r.reported).map((r) => r.accession), studies: rows, caveat: 'extracted = keyword mentions with the source sentence; verify against the sentence and the images. Negated mentions are in negations.' };
    },
  },
  {
    name: 'imaging_render',
    description: 'Render one image/slice of a study as a JPEG the agent can look at, with CT window presets (Lung, Mediastinum, Soft Tissue, Bone or explicit center/width), optional crop (fractions of width/height), optional 10% grid to read positions as fractions, optional marks ([{x,y}] fractions) drawn as circles. Also returns geometry: slice position (mm, same as the viewer), pixel spacing, rows/columns, instance count, so slice-by-slice review and mm measurements are possible. Select by accession/study_id (+ series_uid, instance_index 0-based sorted by InstanceNumber, or sop_uid).',
    inputSchema: { type: 'object', properties: { accession: { type: 'string' }, study_id: { type: 'string' }, mrn: { type: 'string' }, series_uid: { type: 'string' }, instance_index: { type: 'integer' }, sop_uid: { type: 'string' }, window: { type: 'string', description: 'Lung | Mediastinum | Soft Tissue | Bone | Brain | auto' }, center: { type: 'number' }, width: { type: 'number' }, crop: { type: 'object', description: '{x0,y0,x1,y1} fractions' }, max_size: { type: 'integer', description: 'longest side in px, default 1024' }, grid: { type: 'boolean' }, marks: { type: 'array', items: { type: 'object' } }, metadata_only: { type: 'boolean' } }, required: [] },
    run: async (a, h) => {
      const { study } = await resolveStudy(h, a); const { series, list, idx, inst } = pickInstance(study, a);
      const file = await fetchDicom(h, study, series.uid, inst.uid); const info = pixelsAny(file); const geo = geometry(file, info);
      const meta = { accession: accessionOf(study), studyId: study.id, seriesUid: series.uid, sopUid: inst.uid, instanceIndex: idx, instanceCount: list.length, ...geo };
      if (a.metadata_only) return meta;
      const frame = info.frame(0); const win = a.center != null && a.width ? { center: a.center, width: a.width } : WINDOW_PRESETS[a.window] || (a.window && a.window !== 'auto' ? WINDOW_PRESETS[Object.keys(WINDOW_PRESETS).find((k) => k.toLowerCase().startsWith(String(a.window).toLowerCase().slice(0, 4)))] : null) || autoWindow(frame, info);
      const rgba = toRGBA(frame, info, win);
      const c = a.crop || {}; const x0 = Math.floor((c.x0 ?? 0) * info.columns), y0 = Math.floor((c.y0 ?? 0) * info.rows), x1 = Math.ceil((c.x1 ?? 1) * info.columns), y1 = Math.ceil((c.y1 ?? 1) * info.rows);
      const cw = x1 - x0, ch = y1 - y0; const max = a.max_size || 1024; const sc = Math.min(1, max / Math.max(cw, ch)); const W = Math.max(1, Math.round(cw * sc)), H = Math.max(1, Math.round(ch * sc));
      const out = new Uint8Array(W * H * 3);
      for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) { const sx = x0 + Math.min(cw - 1, Math.floor(x / sc)), sy = y0 + Math.min(ch - 1, Math.floor(y / sc)); const s = (sy * info.columns + sx) * 4, d = (y * W + x) * 3; out[d] = rgba[s]; out[d + 1] = rgba[s + 1]; out[d + 2] = rgba[s + 2]; }
      const put = (x, y, r, g, b) => { if (x >= 0 && y >= 0 && x < W && y < H) { const d = (y * W + x) * 3; out[d] = r; out[d + 1] = g; out[d + 2] = b; } };
      if (a.grid) for (let k = 1; k < 10; k += 1) { const gx = Math.round(((k / 10) * info.columns - x0) * sc), gy = Math.round(((k / 10) * info.rows - y0) * sc); for (let t = 0; t < Math.max(W, H); t += 1) { if (t % 4 < 2) { put(gx, t, 0, 255, 255); put(t, gy, 0, 255, 255); } } }
      for (const m of a.marks || []) { const mx = (m.x * info.columns - x0) * sc, my = (m.y * info.rows - y0) * sc; const R = Math.max(8, Math.round(0.02 * Math.max(W, H))); for (let t = 0; t < 360; t += 2) { const r = t * Math.PI / 180; for (const rr of [R, R + 1]) put(Math.round(mx + rr * Math.cos(r)), Math.round(my + rr * Math.sin(r)), 255, 40, 40); } }
      const jpg = encodeJpeg({ width: W, height: H, channels: 3, data: out, quality: 88 });
      return { content: [{ type: 'text', text: JSON.stringify({ ...meta, window: win, crop: { x0: x0 / info.columns, y0: y0 / info.rows, x1: x1 / info.columns, y1: y1 / info.rows }, renderedSize: [W, H], note: 'positions in this image: fraction = crop.x0 + px/W*(crop.x1-crop.x0)' }) }, { type: 'image', data: Buffer.from(jpg).toString('base64'), mimeType: 'image/jpeg' }] };
    },
  },
  {
    name: 'imaging_measure',
    description: 'Calibrated measurement on one image/slice, computed from the pixel data and header spacing: kind=roi (ellipse: center x,y + radius_mm or radii in mm; returns mean/sd/min/max HU and area mm2), kind=length (two points, mm), kind=arrow/text (a note at a point). Coordinates are fractions of image width/height (x,y) OR pixels (px,py). With save=true the measurement is written through the platform annotation API so it appears in the human viewer and the chart (respects branch and role). Returns the saved annotation id.',
    inputSchema: { type: 'object', properties: { accession: { type: 'string' }, study_id: { type: 'string' }, series_uid: { type: 'string' }, instance_index: { type: 'integer' }, sop_uid: { type: 'string' }, kind: { type: 'string', enum: ['roi', 'length', 'arrow', 'text'] }, points: { type: 'array', description: '[{x,y}] fractions or [{px,py}] pixels; roi: 1 point (center); length/arrow: 2 points', items: { type: 'object' } }, radius_mm: { type: 'number', description: 'roi radius; default 5.64 mm (~1 cm2)' }, label: { type: 'string' }, text: { type: 'string' }, save: { type: 'boolean' } }, required: ['kind', 'points'] },
    run: async (a, h) => {
      const { study } = await resolveStudy(h, a); const { series, idx, inst } = pickInstance(study, a);
      const file = await fetchDicom(h, study, series.uid, inst.uid); const info = pixelsAny(file); const geo = geometry(file, info); const fr = info.frame(0);
      const px = (p) => (p.px != null ? [Number(p.px), Number(p.py)] : [Number(p.x) * info.columns, Number(p.y) * info.rows]);
      const pts = (a.points || []).map(px); const sr = info.rowSpacing, scs = info.columnSpacing; const hu = (i) => fr[i] * info.slope + info.intercept;
      let result = {}; let body = null;
      if (a.kind === 'roi') {
        if (!sr) throw new Error('no pixel spacing in header: cannot calibrate the ROI');
        const [cx, cy] = pts[0]; const rmm = a.radius_mm || Math.sqrt(100 / Math.PI); const rx = rmm / scs, ry = rmm / sr; const vals = [];
        for (let y = Math.floor(cy - ry); y <= Math.ceil(cy + ry); y += 1) for (let x = Math.floor(cx - rx); x <= Math.ceil(cx + rx); x += 1) if (x >= 0 && y >= 0 && x < info.columns && y < info.rows && ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1) vals.push(hu(y * info.columns + x));
        const mean = vals.reduce((s, v) => s + v, 0) / vals.length; const sd = Math.sqrt(vals.reduce((s, v) => s + (v - mean) ** 2, 0) / vals.length);
        result = { meanHU: +mean.toFixed(1), sdHU: +sd.toFixed(1), minHU: Math.min(...vals), maxHU: Math.max(...vals), pixels: vals.length, areaMm2: +(Math.PI * rmm * rmm).toFixed(2), centerPx: [cx, cy], radiusMm: rmm, unit: info.slope === 1 && info.intercept === 0 && geo.modality !== 'CT' ? 'raw pixel value (not HU)' : 'HU' };
        body = { kind: 'ellipse', points: [[cx - rx, cy - ry], [cx + rx, cy + ry]], areaMm2: result.areaMm2, mean: result.meanHU, sd: result.sdHU };
      } else if (a.kind === 'length') {
        if (!sr) throw new Error('no pixel spacing in header'); const mm = Math.hypot((pts[1][0] - pts[0][0]) * scs, (pts[1][1] - pts[0][1]) * sr); result = { lengthMm: +mm.toFixed(1), pointsPx: pts }; body = { kind: 'length', points: pts, mm: result.lengthMm };
      } else { result = { pointsPx: pts }; body = { kind: 'arrow', points: pts.length === 2 ? pts : [pts[0], [pts[0][0] + 40, pts[0][1] + 40]], text: a.text || a.label || '' }; }
      let saved = null;
      if (a.save) saved = await h.api(`/api/pacs/studies/${study.id}/annotations`, { method: 'POST', body: { ...body, series: series.uid, frame: idx, uid: inst.uid, label: a.label || null, text: a.text || null, plane: 'axial', space: 'image', engine: 'canvas' } });
      return { accession: accessionOf(study), studyId: study.id, seriesUid: series.uid, instanceIndex: idx, slicePositionMm: geo.slicePositionMm, pixelSpacingMm: geo.pixelSpacingMm, ...result, saved, provenance: `ImagingStudy/${study.id} series ${series.number} instance ${geo.instanceNumber}` };
    },
  },
  {
    name: 'imaging_report_write',
    description: 'Create or update the radiology report of a study through the same DiagnosticReport path the PACS GUI uses (technique, findings, impression; optional comparison and critical flag). status=preliminary saves a draft; status=final signs it ($transition, radiologist only). Never silently finalizes: final requires confirm_final=true. Returns the report id and status.',
    inputSchema: { type: 'object', properties: { accession: { type: 'string' }, study_id: { type: 'string' }, technique: { type: 'string' }, findings: { type: 'string' }, impression: { type: 'string' }, status: { type: 'string', enum: ['preliminary', 'final'] }, confirm_final: { type: 'boolean' }, critical: { type: 'boolean' }, critical_told: { type: 'string', description: 'who was told, how and when (required if critical and final)' } }, required: ['findings', 'impression'] },
    run: async (a, h) => {
      const { study, patientId } = await resolveStudy(h, a);
      const existing = (await reportsOf(h, patientId)).filter((r) => (r.imagingStudy || []).some((x) => x.reference === `ImagingStudy/${study.id}`) && !ext(r, 'urn:hospital-desktop:addendum-of'));
      const signed = existing.find((r) => ['final', 'amended', 'corrected', 'appended'].includes(r.status)); if (signed) return { error: 'already signed; use the GUI addendum path', reportId: signed.id };
      const draft = existing.find((r) => r.status === 'preliminary');
      const T = 'urn:hospital-desktop:report-technique', F = 'urn:hospital-desktop:report-findings', C = 'urn:hospital-desktop:report-critical', CT = 'urn:hospital-desktop:report-critical-told';
      const doc = { ...(draft || { resourceType: 'DiagnosticReport', subject: { reference: `Patient/${patientId}` }, code: { text: study.description || 'Imaging report' }, imagingStudy: [{ reference: `ImagingStudy/${study.id}` }], effectiveDateTime: study.started || undefined }), status: 'preliminary', conclusion: a.impression,
        extension: [...((draft?.extension || []).filter((e) => ![T, F, C, CT].includes(e.url))), { url: T, valueString: a.technique || 'Not stated.' }, { url: F, valueString: a.findings }, { url: C, valueBoolean: !!a.critical }, ...(a.critical_told ? [{ url: CT, valueString: JSON.stringify({ note: a.critical_told, at: new Date().toISOString() }) }] : [])] };
      const saved = draft ? await h.fhir(`DiagnosticReport/${draft.id}`, { method: 'PUT', body: doc }) : await h.fhir('DiagnosticReport', { method: 'POST', body: doc });
      if (a.status === 'final') { if (!a.confirm_final) return { reportId: saved.id, status: saved.status, note: 'draft saved; pass confirm_final=true to sign' }; if (a.critical && !a.critical_told) throw new Error('critical finding: document who was told before signing'); const fin = await h.fhir(`DiagnosticReport/${saved.id}/$transition`, { method: 'POST', body: { to: 'final' } }); return { reportId: fin.id || saved.id, status: fin.status || 'final', accession: accessionOf(study) }; }
      return { reportId: saved.id, status: saved.status, accession: accessionOf(study) };
    },
  },
  {
    name: 'imaging_slide_fragments',
    description: 'Whole-slide tissue fragment analysis using the platform\'s own calibrated tissue detection (Otsu on optical density, mpp from the slide header): returns every fragment above min_area_mm2 with area in mm2, centroid, bounding box, vertical position (top/middle/bottom third of the slide) and the total tissue area; with save=true each fragment outline is saved as a polygon annotation through the pathology annotation API (visible in the human viewer). Give slide_id or mrn (most recent SM study).',
    inputSchema: { type: 'object', properties: { slide_id: { type: 'string' }, mrn: { type: 'string' }, min_area_mm2: { type: 'number', description: 'default 0.5' }, save: { type: 'boolean' } }, required: [] },
    run: async (a, h) => {
      const { study } = a.slide_id ? { study: await h.fhir(`ImagingStudy/${a.slide_id}`) } : await resolveStudy(h, { mrn: a.mrn, modality: 'SM' });
      const info = await h.api(`/pathology/slides/${study.id}/info`);
      let an; try { an = await h.api(`/api/pathology/slides/${study.id}/analyses`, { method: 'POST', body: { kind: 'tissue', params: { minAreaFraction: 0.0005 } } }); } catch (e) { an = { id: null, fallback: `platform tissue analysis refused (${e.message.slice(0, 120)}); computed from lowest-level tiles with the platform's detectTissue` }; }
      if (!an.id) {
        const lv = info.levels[info.levels.length - 1]; const scale = info.width / lv.width; const sub = Math.ceil(Math.sqrt((lv.width * lv.height) / (1024 * 1024))); const W = Math.floor(lv.width / sub), H = Math.floor(lv.height / sub); const rgb = new Uint8Array(W * H * 3).fill(255);
        for (let ty = 0; ty < lv.tilesDown; ty += 1) for (let tx = 0; tx < lv.tilesAcross; tx += 1) {
          const u = new URL(`/pathology/slides/${study.id}/tiles/${lv.level}/${tx}_${ty}.jpg`, h.base); if (h.branch !== 'main') u.searchParams.set('_branch', h.branch);
          const r = await fetch(u, { headers: { 'X-Role': h.role, 'X-User-Id': `agent-native:${h.role}` } }); if (!r.ok) continue; let t; try { t = decodeJpeg(new Uint8Array(await r.arrayBuffer())); } catch { continue; }
          for (let y = 0; y < t.height; y += sub) for (let x = 0; x < t.width; x += sub) { const X = Math.floor((tx * (lv.tileWidth || info.tileWidth) + x) / sub), Y = Math.floor((ty * (lv.tileLength || info.tileLength) + y) / sub); if (X >= W || Y >= H) continue; const si = (y * t.width + x) * t.channels, d = (Y * W + X) * 3; rgb[d] = t.data[si]; rgb[d + 1] = t.channels === 3 ? t.data[si + 1] : t.data[si]; rgb[d + 2] = t.channels === 3 ? t.data[si + 2] : t.data[si]; }
        }
        const out = detectTissue(rgb, W, H, { minAreaFraction: 0.0005 }); const f = scale * sub;
        an.polygons = out.polygons.map((pg) => ({ points: pg.points.map((q) => [Math.round(q[0] * f), Math.round(q[1] * f)]), areaUm2: info.mpp ? pg.area * f * f * info.mpp * info.mpp : null })); an.threshold = out.threshold;
      }
      const polys = an.result?.polygons || an.polygons || []; const min = a.min_area_mm2 ?? 0.5; const mpp = info.mpp;
      const area = (pts) => { let s = 0; for (let i = 0, j = pts.length - 1; i < pts.length; j = i, i += 1) s += (pts[j][0] + pts[i][0]) * (pts[j][1] - pts[i][1]); return Math.abs(s / 2); };
      const frags = polys.map((p) => { const px = area(p.points); const mm2 = p.areaUm2 != null ? p.areaUm2 / 1e6 : mpp ? px * mpp * mpp / 1e6 : null; const xs = p.points.map((q) => q[0]), ys = p.points.map((q) => q[1]); const cy = ys.reduce((s, v) => s + v, 0) / ys.length, cx = xs.reduce((s, v) => s + v, 0) / xs.length; return { areaMm2: mm2 != null ? +mm2.toFixed(3) : null, centroid: [Math.round(cx), Math.round(cy)], bbox: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], position: cy < info.height / 3 ? 'top' : cy < 2 * info.height / 3 ? 'middle' : 'bottom', points: p.points }; }).filter((f) => f.areaMm2 != null && f.areaMm2 >= min).sort((x, y) => x.centroid[1] - y.centroid[1]);
      const saved = [];
      if (a.save) for (const [i, f] of frags.entries()) { const pts = f.points.length > 2000 ? f.points.filter((_, k) => k % Math.ceil(f.points.length / 2000) === 0) : f.points; saved.push((await h.api(`/api/pathology/slides/${study.id}/annotations`, { method: 'POST', body: { kind: 'polygon', points: pts, areaUm2: f.areaMm2 * 1e6, label: `Fragment ${i + 1} (${f.position}) ${f.areaMm2} mm2`, class: 'tissue', method: 'imaging_slide_fragments: platform tissue detection', analysis: an.id } })).id); }
      const below = polys.length - frags.length;
      return { slideId: study.id, mpp, slideSize: [info.width, info.height], analysisId: an.id, fallback: an.fallback || null, method: 'platform tissue detection (Otsu on optical density, low resolution); areas from mpp calibration', fragmentCount: frags.length, totalAreaMm2: +frags.reduce((s, f) => s + f.areaMm2, 0).toFixed(3), fragments: frags.map(({ points, ...f }) => f), piecesBelowThreshold: below, savedAnnotationIds: saved, caveat: 'Low-resolution threshold: touching fragments may merge and pale tissue may be under-segmented; check with imaging_render-like review in the slide viewer.' };
    },
  },
];


const _KEEP_MAP = {"imaging_render": "imaging_render", "imaging_measure": "imaging_measure"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
