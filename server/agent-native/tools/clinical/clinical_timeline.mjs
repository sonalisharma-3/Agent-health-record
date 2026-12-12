// clinical_multimodal_timeline: Synchronized longitudinal imaging + deduplicated drug-exposure +
// strictly pre-study lab trajectory engine with direct MCP multimodal DICOM image rendering.
import zlib from 'node:zlib';
import { parse as parseDicom, pixels as decodePixels, COMPRESSED_TS } from '../../../../packages/dicom/src/dicom.js';
import {
  resolvePatient, loadEverything, loadMedCatalog, resolveMedAdmin, parseDrugSpec, matchesDrugSpec,
  deduplicateAdmins, parseObservation, accessionOfStudy, studyUidOfStudy, parseTime, toUtc, HOUR_MS,
} from './_shared.mjs';

const round = (x, n = 2) => (x != null && Number.isFinite(x) ? Math.round(x * (10 ** n)) / (10 ** n) : null);

// ---------- Minimal Pure-Node PNG Encoder (for uncompressed / RLE DICOMs) ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crc]);
}

function encodePng(width, height, colorType, pixelBytes) {
  const bpp = colorType === 2 ? 3 : 1;
  const stride = width * bpp;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter None
    Buffer.from(pixelBytes.buffer, pixelBytes.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType; // 0 = grayscale, 2 = RGB
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function trimJpeg(bytes) {
  // Trim any trailing 0x00 DICOM padding byte after EOI (FF D9)
  let end = bytes.length;
  for (let i = bytes.length - 2; i >= Math.max(0, bytes.length - 16); i -= 1) {
    if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) { end = i + 2; break; }
  }
  return bytes.subarray(0, end);
}

async function fetchRenderedStudyImage(study, h) {
  const studyUid = studyUidOfStudy(study);
  const series = (study.series || []).find((s) => s.instance?.length);
  const inst = series?.instance?.[Math.floor((series.instance.length - 1) / 2)];
  if (!studyUid || !series?.uid || !inst?.uid) {
    return { error: 'Study missing DICOM UIDs for image retrieval' };
  }
  const u = new URL('/dicom-web/wado', h.base);
  u.searchParams.set('studyUID', studyUid);
  u.searchParams.set('seriesUID', series.uid);
  u.searchParams.set('objectUID', inst.uid);
  if (h.branch && h.branch !== 'main') u.searchParams.set('_branch', h.branch);

  const res = await fetch(u, { headers: { 'X-Role': h.role || 'physician', 'X-User-Id': `agent-native:${h.role || 'physician'}` } });
  if (!res.ok) return { error: `WADO retrieve failed (${res.status})` };
  const buf = new Uint8Array(await res.arrayBuffer());
  const dcm = parseDicom(buf);
  const rawPix = dcm.get('PixelData');

  // Encapsulated JPEG baseline/extended -> already valid JPEG bitstream!
  if (rawPix?.encapsulated && [COMPRESSED_TS.JPEG_BASELINE, COMPRESSED_TS.JPEG_EXTENDED].includes(dcm.transferSyntax)) {
    const totalLen = rawPix.fragments.reduce((n, f) => n + f.length, 0);
    const joined = new Uint8Array(totalLen);
    let off = 0;
    for (const f of rawPix.fragments) { joined.set(f, off); off += f.length; }
    const jpeg = trimJpeg(joined);
    return {
      mimeType: 'image/jpeg',
      data: Buffer.from(jpeg).toString('base64'),
      width: dcm.num('Columns'),
      height: dcm.num('Rows'),
      photometric: dcm.str('PhotometricInterpretation') || 'MONOCHROME2',
      transferSyntax: dcm.transferSyntax,
      bytes: jpeg.length,
    };
  }

  // Uncompressed or RLE -> decode via packages/dicom and encode grayscale/RGB PNG
  const px = decodePixels(dcm);
  const frame = px.frame(0);
  const n = px.rows * px.columns;
  if (px.samples === 3 && px.bitsAllocated === 8) {
    const png = encodePng(px.columns, px.rows, 2, frame);
    return { mimeType: 'image/png', data: png.toString('base64'), width: px.columns, height: px.rows, photometric: px.photometric, bytes: png.length };
  }
  // Grayscale window/level to 8-bit
  const vals = new Float32Array(n);
  let lo = Infinity; let hi = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const v = frame[i] * px.slope + px.intercept;
    vals[i] = v;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const wc = px.windowCenter ?? (lo + hi) / 2;
  const ww = Math.max(px.windowWidth ?? (hi - lo || 1), 1);
  const minV = wc - ww / 2;
  const inv = px.photometric === 'MONOCHROME1';
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    let g = Math.round(((vals[i] - minV) / ww) * 255);
    if (g < 0) g = 0; else if (g > 255) g = 255;
    out[i] = inv ? 255 - g : g;
  }
  const png = encodePng(px.columns, px.rows, 0, out);
  return { mimeType: 'image/png', data: png.toString('base64'), width: px.columns, height: px.rows, photometric: px.photometric, bytes: png.length };
}

function extStr(doc, url) {
  return (doc?.extension || []).find((e) => e.url === url)?.valueString ?? null;
}

function matchLabByName(o, labName) {
  if (o.status === 'cancelled' || o.status === 'entered-in-error') return false;
  if (o.specimen_type !== 'blood' && o.specimen_type !== 'unspecified') return false;
  if (o.value == null && !o.value_string) return false;
  const w = String(labName || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const d = String(o.display || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (!w) return false;
  if (w === 'ntprobnp' || w === 'probnp' || w === 'bnp') return d.includes('ntprobnp') || d === 'bnp' || d.includes('natriuretic');
  if (w === 'creatinine' || w === 'cr') return o.code === '50912' || o.code === '2160-0' || d === 'creatinine';
  return d === w || d.includes(w);
}

const _rawTools = [
  {
    name: 'clinical_multimodal_timeline',
    description:
      'Build one synchronized longitudinal timeline aligning serial imaging studies (with accession numbers, exact UTC timestamps, unread/final status, and prior DiagnosticReport impressions/findings), pre-film deduplicated medication exposure (e.g., 24h IV furosemide mg before each film), and strictly pre-film labs (e.g., last Creatinine and NT-proBNP before each film, returning explicit "none on file" to prevent future-admission temporal leakage). When render_images=true, fetches and renders DICOM pixels directly from PACS via /dicom-web/wado as MCP multimodal image blocks alongside prior comparison films.',
    inputSchema: {
      type: 'object',
      properties: {
        mrn: { type: 'string', description: 'Patient MRN.' },
        patient_id: { type: 'string', description: 'Patient FHIR UUID.' },
        modality: { type: 'string', description: 'Optional modality filter (e.g., "DX", "CR", "CT", "XR").' },
        accessions: { type: 'array', items: { type: 'string' }, description: 'Optional specific accession numbers to focus/render (all patient studies remain in timeline context).' },
        unread_only: { type: 'boolean', description: 'If true, focus image rendering on unread studies (plus immediate prior comparison if include_prior_image=true).' },
        drug_exposure: {
          type: 'object',
          description: 'Pre-film medication exposure to quantify before each film (default { drug: "furosemide (IV)", lookback_hours: 24 }).',
          properties: {
            drug: { type: 'string' },
            lookback_hours: { type: 'number' },
          },
        },
        lab_names: {
          type: 'array',
          items: { type: 'string' },
          description: 'Blood/serum labs to align strictly before each film (default ["Creatinine", "NTproBNP"]).',
        },
        render_images: { type: 'boolean', description: 'When true, retrieve DICOM pixel data via /dicom-web/wado and attach MCP image blocks (default true).' },
        include_prior_image: { type: 'boolean', description: 'When rendering images, also attach the immediate prior comparison film before the earliest target study (default true).' },
        max_images: { type: 'number', description: 'Maximum number of rendered images to attach (default 4, max 6).' },
      },
    },
    run: async (args, h) => {
      const pt = await resolvePatient(h, { mrn: args.mrn, patient_id: args.patient_id });
      const [ev, medCatalog] = await Promise.all([loadEverything(h, pt.id), loadMedCatalog(h)]);

      const modalityFilter = args.modality ? String(args.modality).toUpperCase() : null;
      const nonSmStudies = ev.studies.filter((s) => !(s.modality || []).some((m) => m.code === 'SM'));
      const filteredStudies = nonSmStudies
        .filter((s) => {
          if (!modalityFilter) return true;
          const mod = (s.modality?.[0]?.code || s.series?.[0]?.modality?.code || '').toUpperCase();
          if (modalityFilter === 'XR') return ['DX', 'CR', 'XR'].includes(mod);
          return mod === modalityFilter;
        })
        .sort((a, b) => (parseTime(a.started) ?? 0) - (parseTime(b.started) ?? 0));

      const reportsByStudy = new Map();
      for (const r of ev.reports) {
        if ((r.extension || []).some((e) => e.url === 'urn:hospital-desktop:addendum-of')) continue;
        for (const ref of r.imagingStudy || []) {
          if (ref.reference) reportsByStudy.set(ref.reference, r);
        }
      }

      const drugCfg = {
        drug: args.drug_exposure?.drug || 'furosemide (IV)',
        lookback_hours: Number(args.drug_exposure?.lookback_hours) > 0 ? Number(args.drug_exposure.lookback_hours) : 24,
      };
      const drugSpec = parseDrugSpec(drugCfg.drug);
      const allGiven = ev.medAdmins
        .map((m) => resolveMedAdmin(m, ev.medRequestMap, medCatalog))
        .filter((a) => a.administered && a.start_ms != null && matchesDrugSpec(a, drugSpec));

      const labNames = Array.isArray(args.lab_names) && args.lab_names.length ? args.lab_names : ['Creatinine', 'NTproBNP'];
      const parsedObs = ev.observations.map((o) => parseObservation(o, ev.specimenMap)).filter((o) => o.time_ms != null);
      const labsByKey = new Map(labNames.map((ln) => [ln, parsedObs.filter((o) => matchLabByName(o, ln)).sort((a, b) => a.time_ms - b.time_ms)]));

      const timeline = filteredStudies.map((s, idx) => {
        const sMs = parseTime(s.started);
        const acc = accessionOfStudy(s);
        const rep = reportsByStudy.get(`ImagingStudy/${s.id}`) || null;
        const prior = idx > 0 ? filteredStudies[idx - 1] : null;

        // Pre-study deduplicated medication exposure
        const winStart = sMs != null ? sMs - drugCfg.lookback_hours * HOUR_MS : null;
        const rawWindowDoses = sMs != null ? allGiven.filter((a) => a.start_ms > winStart && a.start_ms <= sMs) : [];
        const { deduplicated, dedup_pairs } = deduplicateAdmins(rawWindowDoses, { windowMinutes: 30 });
        const totalDose = round(deduplicated.reduce((sum, d) => sum + (d.dose_value || 0), 0), 2);
        const unit = deduplicated.find((d) => d.dose_unit)?.dose_unit || 'mg';

        // Strictly pre-study labs
        const labsBefore = {};
        for (const ln of labNames) {
          const pool = labsByKey.get(ln) || [];
          const priorLabs = sMs != null ? pool.filter((o) => o.time_ms <= sMs) : [];
          const futureLabs = sMs != null ? pool.filter((o) => o.time_ms > sMs) : [];
          const last = priorLabs.at(-1) || null;
          labsBefore[ln] = last
            ? {
                value: last.value,
                value_string: last.value_string,
                unit: last.unit,
                flag: last.flag,
                time_utc: last.time_utc,
                hours_before_film: round((sMs - last.time_ms) / HOUR_MS, 2),
                ref: last.ref,
              }
            : {
                status: 'none on file',
                value: null,
                time_utc: null,
                note: futureLabs.length
                  ? `0 results on or before ${toUtc(sMs)} (${futureLabs.length} later result(s) starting ${futureLabs[0].time_utc} excluded to prevent temporal leakage)`
                  : 'No results on file for this patient',
              };
        }

        return {
          index: idx,
          accession: acc,
          study_id: s.id,
          study_ref: `ImagingStudy/${s.id}`,
          started_utc: toUtc(sMs),
          started_raw: s.started,
          modality: s.modality?.[0]?.code || s.series?.[0]?.modality?.code || 'OT',
          description: s.description || '',
          report_status: !rep ? 'unread' : rep.status,
          prior_accession: prior ? accessionOfStudy(prior) : null,
          prior_started_utc: prior ? toUtc(prior.started) : null,
          report: rep ? {
            ref: `DiagnosticReport/${rep.id}`,
            status: rep.status,
            issued_utc: toUtc(rep.issued),
            impression: rep.conclusion || null,
            findings: extStr(rep, 'urn:hospital-desktop:report-findings'),
            technique: extStr(rep, 'urn:hospital-desktop:report-technique'),
          } : null,
          pre_film_drug_exposure: {
            drug: drugCfg.drug,
            lookback_hours: drugCfg.lookback_hours,
            total_dose: totalDose,
            unit,
            deduplicated_dose_count: deduplicated.length,
            cross_profile_duplicates_merged: dedup_pairs.length,
            doses: deduplicated.map((d) => ({
              time_utc: d.time_utc,
              dose: d.dose_value,
              unit: d.dose_unit,
              route: d.route,
              sources: d.sources,
              provenance_refs: d.provenance_refs,
            })),
          },
          last_labs_before_film: labsBefore,
        };
      });

      // Choose which studies to render visually
      const renderImages = args.render_images !== false;
      const includePrior = args.include_prior_image !== false;
      const maxImages = Math.min(Math.max(Number(args.max_images) || 4, 1), 6);
      const wantAccs = new Set((args.accessions || []).map((a) => String(a).trim()));

      let renderTargets = [];
      if (renderImages && filteredStudies.length) {
        let primaryIndices = [];
        if (wantAccs.size) {
          primaryIndices = timeline.filter((t) => wantAccs.has(String(t.accession))).map((t) => t.index);
        } else if (args.unread_only) {
          primaryIndices = timeline.filter((t) => t.report_status === 'unread').map((t) => t.index);
        } else {
          const unread = timeline.filter((t) => t.report_status === 'unread').map((t) => t.index);
          primaryIndices = unread.length ? unread : [timeline.length - 1];
        }
        const chosenSet = new Set(primaryIndices);
        if (includePrior && primaryIndices.length) {
          const earliest = Math.min(...primaryIndices);
          if (earliest > 0) chosenSet.add(earliest - 1);
        }
        renderTargets = [...chosenSet].sort((a, b) => a - b).slice(0, maxImages);
      }

      const renderedMeta = [];
      const imageBlocks = [];
      for (const idx of renderTargets) {
        const s = filteredStudies[idx];
        const t = timeline[idx];
        const roleTag = t.report_status === 'unread' ? 'UNREPORTED TARGET' : 'PRIOR / REPORTED COMPARISON';
        try {
          const img = await fetchRenderedStudyImage(s, h);
          if (img.error) {
            renderedMeta.push({ accession: t.accession, started_utc: t.started_utc, role: roleTag, error: img.error });
          } else {
            renderedMeta.push({ accession: t.accession, started_utc: t.started_utc, role: roleTag, mimeType: img.mimeType, width: img.width, height: img.height, bytes: img.bytes });
            imageBlocks.push({
              type: 'text',
              text: `[IMAGE ${imageBlocks.length / 2 + 1}] ${roleTag} | Accession ${t.accession} | ${t.started_utc} UTC | ${t.description} | Pre-film ${drugCfg.lookback_hours}h ${drugCfg.drug}: ${t.pre_film_drug_exposure.total_dose} ${t.pre_film_drug_exposure.unit}${t.report?.impression ? ` | Prior Impression: ${t.report.impression.replace(/\s+/g, ' ').slice(0, 220)}` : ' | (UNREPORTED)'}`,
            });
            imageBlocks.push({ type: 'image', data: img.data, mimeType: img.mimeType });
          }
        } catch (err) {
          renderedMeta.push({ accession: t.accession, started_utc: t.started_utc, role: roleTag, error: err.message });
        }
      }

      const payload = {
        branch: h.branch,
        mrn: pt.mrn,
        patient_id: pt.id,
        total_studies: timeline.length,
        unread_count: timeline.filter((t) => t.report_status === 'unread').length,
        drug_exposure_config: drugCfg,
        labs_aligned: labNames,
        rendered_images: renderedMeta,
        timeline,
      };

      if (!imageBlocks.length) return payload;
      return {
        content: [
          { type: 'text', text: JSON.stringify(payload, null, 1) },
          ...imageBlocks,
        ],
      };
    },
  },
];


const _KEEP_MAP = {"clinical_multimodal_timeline": "clinical_multimodal_timeline"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
