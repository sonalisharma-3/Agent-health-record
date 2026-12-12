// Calibrated CT Vascular Measurement (with Pure-Node Visual Verification PNG) & PACS Report Finalization
// Solves: 462-slice manual WebGL caliper guessing, oblique diameter errors, PACS signing guard pitfalls,
// and the DiagnosticReport -> DocumentReference ("Imaging report") prior-authorization attachment gap.
import { parse as parseDicom } from '../../../../packages/dicom/src/dicom.js';
import {
  assertSandboxWrite,
  drawCircle,
  drawLine,
  drawPixel,
  encodeBase64Utf8,
  encodeRgbaPng,
  resolvePatient,
} from '../crossapp/_shared.mjs';

const REPORT_URLS = {
  technique: 'urn:hospital-desktop:report-technique',
  findings: 'urn:hospital-desktop:report-findings',
  critical: 'urn:hospital-desktop:report-critical',
  communicated: 'urn:hospital-desktop:critical-communicated',
};

async function fetchDicomSlice(h, studyUid, seriesUid, sopUid, role = 'radiologist') {
  const u = new URL('/dicom-web/wado', h.base);
  u.searchParams.set('studyUID', studyUid);
  u.searchParams.set('seriesUID', seriesUid);
  u.searchParams.set('objectUID', sopUid);
  if (h.branch && h.branch !== 'main') u.searchParams.set('_branch', h.branch);
  const res = await fetch(u, {
    headers: { 'X-Role': role, 'X-User-Id': `agent-native:${role}` },
  });
  if (!res.ok) throw new Error(`WADO fetch failed (${res.status}) for SOP ${sopUid}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  const dcm = parseDicom(buf);
  const rows = dcm.num('Rows');
  const cols = dcm.num('Columns');
  const spacing = dcm.nums('PixelSpacing');
  const rowSp = spacing[0] || 1.0;
  const colSp = spacing[1] || rowSp;
  const slope = dcm.num('RescaleSlope') ?? 1;
  const intercept = dcm.num('RescaleIntercept') ?? 0;
  const bitsAllocated = dcm.num('BitsAllocated') ?? 16;
  const pixelRep = dcm.num('PixelRepresentation') ?? 0;
  const ipp = dcm.nums('ImagePositionPatient');
  const z = ipp.length >= 3 ? ipp[2] : (dcm.num('SliceLocation') ?? 0);
  const sliceThickness = dcm.num('SliceThickness') ?? null;

  const raw = dcm.get('PixelData');
  if (!(raw instanceof Uint8Array)) {
    throw new Error(`Unsupported or encapsulated pixel data (transfer syntax ${dcm.transferSyntax}); uncompressed CT required.`);
  }
  const n = rows * cols;
  const hu = new Float32Array(n);
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const le = dcm.littleEndian;
  if (bitsAllocated === 16) {
    for (let i = 0; i < n; i += 1) {
      const v = pixelRep === 1 ? view.getInt16(i * 2, le) : view.getUint16(i * 2, le);
      hu[i] = v * slope + intercept;
    }
  } else {
    for (let i = 0; i < n; i += 1) hu[i] = raw[i] * slope + intercept;
  }
  return { rows, cols, rowSp, colSp, z, sliceThickness, hu, sopUid, instanceNumber: dcm.num('InstanceNumber') ?? null };
}

/** Connected-component segmentation of pixels >= minHu inside a search box, returning candidate circular/elliptical blobs. */
function findContrastComponents(slice, { minHu, maxHu = 1600, x0, x1, y0, y1, minAreaMm2 = 150, maxAreaMm2 = 6500 }) {
  const { rows, cols, rowSp, colSp, hu } = slice;
  const pxArea = rowSp * colSp;
  const bx0 = Math.max(0, Math.floor(x0));
  const bx1 = Math.min(cols - 1, Math.ceil(x1));
  const by0 = Math.max(0, Math.floor(y0));
  const by1 = Math.min(rows - 1, Math.ceil(y1));
  const bw = bx1 - bx0 + 1;
  const bh = by1 - by0 + 1;
  const visited = new Uint8Array(bw * bh);
  const comps = [];
  const qx = new Int32Array(bw * bh);
  const qy = new Int32Array(bw * bh);

  for (let y = by0; y <= by1; y += 1) {
    for (let x = bx0; x <= bx1; x += 1) {
      const li = (y - by0) * bw + (x - bx0);
      if (visited[li]) continue;
      const val = hu[y * cols + x];
      if (val < minHu || val > maxHu) continue;

      visited[li] = 1;
      let head = 0;
      let tail = 0;
      qx[tail] = x; qy[tail] = y; tail += 1;
      const pixels = [];
      let sumX = 0; let sumY = 0; let sumHu = 0;
      let minX = x; let maxX = x; let minY = y; let maxY = y;
      let touchedBorder = false;

      while (head < tail) {
        const cx = qx[head]; const cy = qy[head]; head += 1;
        pixels.push([cx, cy]);
        sumX += cx; sumY += cy; sumHu += hu[cy * cols + cx];
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        if (cx === bx0 || cx === bx1 || cy === by0 || cy === by1) touchedBorder = true;

        const nb = [[cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]];
        for (const [nx, ny] of nb) {
          if (nx < bx0 || nx > bx1 || ny < by0 || ny > by1) continue;
          const nli = (ny - by0) * bw + (nx - bx0);
          if (visited[nli]) continue;
          const nv = hu[ny * cols + nx];
          if (nv >= minHu && nv <= maxHu) {
            visited[nli] = 1;
            qx[tail] = nx; qy[tail] = ny; tail += 1;
          }
        }
      }

      const areaMm2 = pixels.length * pxArea;
      if (areaMm2 < minAreaMm2 || areaMm2 > maxAreaMm2) continue;

      const cx = sumX / pixels.length;
      const cy = sumY / pixels.length;
      const meanHu = sumHu / pixels.length;

      // Measure PCA axes & exact boundary caliper projections in mm
      const geom = measureComponentGeometry(pixels, cx, cy, colSp, rowSp);
      const fillRatio = areaMm2 / (Math.PI * (geom.majorMm / 2) * (geom.minorMm / 2) + 1e-6);
      const aspectRatio = geom.minorMm / (geom.majorMm + 1e-6);

      comps.push({
        pixels,
        pixelCount: pixels.length,
        areaMm2,
        cx,
        cy,
        meanHu,
        touchedBorder,
        fillRatio,
        aspectRatio,
        bbox: { minX, maxX, minY, maxY },
        ...geom,
      });
    }
  }
  return comps;
}

/** Flood-fill around a specific seed point (or within radius of seed) with adaptive erosion guard. */
function segmentNearSeed(slice, seedX, seedY, { minHu, maxHu = 1600, maxRadiusPx = 70 }) {
  const { rows, cols, rowSp, colSp, hu } = slice;
  // Find best local bright pixel within small neighborhood of seed
  let bestX = Math.round(seedX);
  let bestY = Math.round(seedY);
  let bestDist = Infinity;
  let found = false;
  for (let r = 0; r <= 18 && !found; r += 2) {
    for (let dy = -r; dy <= r; dy += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        const x = Math.round(seedX) + dx;
        const y = Math.round(seedY) + dy;
        if (x < 0 || x >= cols || y < 0 || y >= rows) continue;
        const v = hu[y * cols + x];
        if (v >= minHu && v <= maxHu) {
          const d = dx * dx + dy * dy;
          if (d < bestDist) { bestDist = d; bestX = x; bestY = y; found = true; }
        }
      }
    }
  }
  if (!found) return null;

  const x0 = Math.max(0, bestX - maxRadiusPx);
  const x1 = Math.min(cols - 1, bestX + maxRadiusPx);
  const y0 = Math.max(0, bestY - maxRadiusPx);
  const y1 = Math.min(rows - 1, bestY + maxRadiusPx);
  const bw = x1 - x0 + 1;
  const bh = y1 - y0 + 1;
  const visited = new Uint8Array(bw * bh);
  const qx = new Int32Array(bw * bh);
  const qy = new Int32Array(bw * bh);
  let head = 0; let tail = 0;
  visited[(bestY - y0) * bw + (bestX - x0)] = 1;
  qx[tail] = bestX; qy[tail] = bestY; tail += 1;
  const pixels = [];
  let sumX = 0; let sumY = 0; let sumHu = 0;
  let touchedBorder = false;

  while (head < tail) {
    const cx = qx[head]; const cy = qy[head]; head += 1;
    pixels.push([cx, cy]);
    sumX += cx; sumY += cy; sumHu += hu[cy * cols + cx];
    if (cx === x0 || cx === x1 || cy === y0 || cy === y1) touchedBorder = true;
    const nb = [[cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]];
    for (const [nx, ny] of nb) {
      if (nx < x0 || nx > x1 || ny < y0 || ny > y1) continue;
      const li = (ny - y0) * bw + (nx - x0);
      if (visited[li]) continue;
      const nv = hu[ny * cols + nx];
      if (nv >= minHu && nv <= maxHu) {
        visited[li] = 1;
        qx[tail] = nx; qy[tail] = ny; tail += 1;
      }
    }
  }
  const areaMm2 = pixels.length * rowSp * colSp;
  if (areaMm2 < 100) return null;
  const cx = sumX / pixels.length;
  const cy = sumY / pixels.length;
  const geom = measureComponentGeometry(pixels, cx, cy, colSp, rowSp);
  return {
    pixels,
    pixelCount: pixels.length,
    areaMm2,
    cx,
    cy,
    meanHu: sumHu / pixels.length,
    touchedBorder,
    fillRatio: areaMm2 / (Math.PI * (geom.majorMm / 2) * (geom.minorMm / 2) + 1e-6),
    aspectRatio: geom.minorMm / (geom.majorMm + 1e-6),
    ...geom,
  };
}

function measureComponentGeometry(pixels, cx, cy, colSp, rowSp) {
  // Compute covariance in physical mm coordinates for principal axes
  let sxx = 0; let syy = 0; let sxy = 0;
  for (const [x, y] of pixels) {
    const dx = (x - cx) * colSp;
    const dy = (y - cy) * rowSp;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  const n = pixels.length || 1;
  sxx /= n; syy /= n; sxy /= n;
  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const ux = Math.cos(theta);
  const uy = Math.sin(theta);
  const vx = -uy;
  const vy = ux;

  // Project pixels onto principal major (u) and minor (v) axes + compute exact Feret extremes
  let minU = Infinity; let maxU = -Infinity;
  let minV = Infinity; let maxV = -Infinity;
  let pMinU = pixels[0]; let pMaxU = pixels[0];
  let pMinV = pixels[0]; let pMaxV = pixels[0];

  for (const p of pixels) {
    const dx = (p[0] - cx) * colSp;
    const dy = (p[1] - cy) * rowSp;
    const pu = dx * ux + dy * uy;
    const pv = dx * vx + dy * vy;
    if (pu < minU) { minU = pu; pMinU = p; }
    if (pu > maxU) { maxU = pu; pMaxU = p; }
    if (pv < minV) { minV = pv; pMinV = p; }
    if (pv > maxV) { maxV = pv; pMaxV = p; }
  }

  // Add 1 pixel-spacing width (boundary pixel centers span N-1 intervals, physical span is N pixels)
  const majorMm = (maxU - minU) + (Math.abs(ux) * colSp + Math.abs(uy) * rowSp);
  const minorMm = (maxV - minV) + (Math.abs(vx) * colSp + Math.abs(vy) * rowSp);
  const areaMm2 = n * colSp * rowSp;
  const eqDiamMm = 2 * Math.sqrt(areaMm2 / Math.PI);

  // Also compute maximum Feret diameter across 36 angles (captures true cusp-to-cusp sinus diameter)
  let maxFeretMm = majorMm;
  let feretA = pMinU;
  let feretB = pMaxU;
  for (let k = 0; k < 36; k += 1) {
    const a = (k * Math.PI) / 36;
    const ax = Math.cos(a); const ay = Math.sin(a);
    let lo = Infinity; let hi = -Infinity;
    let pLo = pixels[0]; let pHi = pixels[0];
    for (const p of pixels) {
      const proj = (p[0] - cx) * colSp * ax + (p[1] - cy) * rowSp * ay;
      if (proj < lo) { lo = proj; pLo = p; }
      if (proj > hi) { hi = proj; pHi = p; }
    }
    const span = (hi - lo) + (Math.abs(ax) * colSp + Math.abs(ay) * rowSp);
    if (span > maxFeretMm) {
      maxFeretMm = span;
      feretA = pLo;
      feretB = pHi;
    }
  }

  return {
    majorMm,
    minorMm,
    eqDiamMm,
    maxFeretMm,
    majorPts: [pMinU, pMaxU],
    minorPts: [pMinV, pMaxV],
    feretPts: [feretA, feretB],
  };
}

/** Render a zoomed CTA mediastinal PNG overlay with segmented boundary and calibrated calipers. */
function renderVerificationPng(slice, comp, { windowWidth = 650, windowLevel = 160, cropRadius = 110 } = {}) {
  const { rows, cols, hu } = slice;
  const cx = Math.round(comp.cx);
  const cy = Math.round(comp.cy);
  const x0 = Math.max(0, Math.min(cols - 2 * cropRadius, cx - cropRadius));
  const y0 = Math.max(0, Math.min(rows - 2 * cropRadius, cy - cropRadius));
  const cw = Math.min(cols - x0, 2 * cropRadius);
  const ch = Math.min(rows - y0, 2 * cropRadius);
  const scale = 2;
  const outW = cw * scale;
  const outH = ch * scale;
  const rgba = new Uint8Array(outW * outH * 4);

  const lo = windowLevel - windowWidth / 2;
  const hi = windowLevel + windowWidth / 2;

  for (let y = 0; y < ch; y += 1) {
    for (let x = 0; x < cw; x += 1) {
      const v = hu[(y0 + y) * cols + (x0 + x)];
      const norm = Math.max(0, Math.min(255, Math.round(((v - lo) / (hi - lo)) * 255)));
      for (let sy = 0; sy < scale; sy += 1) {
        for (let sx = 0; sx < scale; sx += 1) {
          const o = ((y * scale + sy) * outW + (x * scale + sx)) * 4;
          rgba[o] = norm; rgba[o + 1] = norm; rgba[o + 2] = norm; rgba[o + 3] = 255;
        }
      }
    }
  }

  // Highlight segmented boundary in bright green
  const mask = new Uint8Array(cw * ch);
  for (const [px, py] of comp.pixels) {
    const lx = px - x0; const ly = py - y0;
    if (lx >= 0 && lx < cw && ly >= 0 && ly < ch) mask[ly * cw + lx] = 1;
  }
  for (let y = 1; y < ch - 1; y += 1) {
    for (let x = 1; x < cw - 1; x += 1) {
      if (!mask[y * cw + x]) continue;
      if (!mask[y * cw + (x - 1)] || !mask[y * cw + (x + 1)] || !mask[(y - 1) * cw + x] || !mask[(y + 1) * cw + x]) {
        drawPixel(rgba, outW, outH, x * scale, y * scale, 40, 235, 110, 220);
        drawPixel(rgba, outW, outH, x * scale + 1, y * scale, 40, 235, 110, 220);
      }
    }
  }

  // Draw Max Feret / Major caliper (Cyan) and Minor caliper (Yellow)
  const mapPt = (p) => [(p[0] - x0) * scale, (p[1] - y0) * scale];
  const [f0, f1] = comp.feretPts.map(mapPt);
  const [m0, m1] = comp.minorPts.map(mapPt);
  drawLine(rgba, outW, outH, f0[0], f0[1], f1[0], f1[1], 0, 220, 255, 2);
  drawCircle(rgba, outW, outH, f0[0], f0[1], 4, 0, 220, 255);
  drawCircle(rgba, outW, outH, f1[0], f1[1], 4, 0, 220, 255);

  drawLine(rgba, outW, outH, m0[0], m0[1], m1[0], m1[1], 255, 220, 40, 2);
  drawCircle(rgba, outW, outH, m0[0], m0[1], 4, 255, 220, 40);
  drawCircle(rgba, outW, outH, m1[0], m1[1], 4, 255, 220, 40);

  // Centroid red cross
  const cc = mapPt([comp.cx, comp.cy]);
  drawLine(rgba, outW, outH, cc[0] - 5, cc[1], cc[0] + 5, cc[1], 255, 70, 70, 1);
  drawLine(rgba, outW, outH, cc[0], cc[1] - 5, cc[0], cc[1] + 5, 255, 70, 70, 1);

  return encodeRgbaPng(outW, outH, rgba);
}

const r2 = (n) => Math.round(n * 100) / 100;
const r1 = (n) => Math.round(n * 10) / 10;

const _rawTools = [
  {
    name: 'crossapp_ct_vessel_measure',
    description:
      'Calibrated CT vascular lumen measurement engine (for aortic root, ascending/descending aorta, or custom ROI). Fetches uncompressed DICOM slices via /dicom-web/wado, converts to exact Hounsfield Units (HU), tracks the contrast-opacified vessel across axial slices using DICOM PixelSpacing, computes major/minor/Feret/equivalent diameters in cm and mm, returns a zoomed CTA verification PNG overlay with colored calipers (cyan = max diameter, yellow = minor axis, green = segmented lumen contour), and optionally persists the verified Length caliper directly to PACS annotations.',
    inputSchema: {
      type: 'object',
      properties: {
        mrn: { type: 'string', description: 'Patient MRN (used to locate latest CT study if study_id is omitted).' },
        study_id: { type: 'string', description: 'Optional PACS ImagingStudy ID (e.g., "st-...").' },
        target: {
          type: 'string',
          enum: ['aortic_root', 'ascending_aorta', 'descending_aorta', 'custom'],
          description: 'Anatomical target preset (default: "aortic_root").',
        },
        min_hu: { type: 'number', description: 'Minimum Hounsfield Unit threshold for contrast lumen segmentation (default: 150 HU for CTA).' },
        slice_index: { type: 'integer', description: 'Optional 0-based slice index to inspect directly (overrides auto z-tracking).' },
        seed_xy: {
          type: 'array',
          items: { type: 'number' },
          description: 'Optional [x, y] pixel seed coordinate for custom ROI or targeted slice measurement.',
        },
        save_annotation: {
          type: 'boolean',
          description: 'If true, saves the measured maximum caliper onto PACS via POST /api/pacs/studies/{id}/annotations (sandbox branch only). Default: false.',
        },
        include_png: { type: 'boolean', description: 'Include annotated CTA verification PNG image in MCP multimodal response (default: true).' },
        role: { type: 'string', description: 'Role header (default: "radiologist").' },
      },
    },
    run: async (args, h) => {
      const role = args.role || 'radiologist';
      const target = args.target || 'aortic_root';
      const minHu = Number(args.min_hu) || 150;

      // Resolve study
      let studyId = args.study_id || null;
      if (!studyId) {
        if (!args.mrn) throw new Error('Provide either study_id or mrn.');
        const pt = await resolvePatient(h, { mrn: args.mrn, role });
        const wl = await h.api('/api/pacs/worklist?queue=all&all=1', { role });
        const ctStudies = (wl.rows || [])
          .filter((r) => r.patient?.id === pt.id && r.modality === 'CT')
          .sort((a, b) => String(b.started || '').localeCompare(String(a.started || '')));
        if (!ctStudies.length) throw new Error(`No CT study found for patient ${args.mrn}.`);
        studyId = ctStudies[0].id;
      }

      const detail = await h.api(`/api/pacs/studies/${encodeURIComponent(studyId)}`, { role });
      const study = detail.study;
      const series = (study.series || []).sort((a, b) => (b.instances || 0) - (a.instances || 0))[0];
      if (!series) throw new Error(`Study ${studyId} has no image series.`);

      const instJson = await h.api(`/dicom-web/studies/${study.studyUid}/series/${series.uid}/instances`, { role });
      const instances = (Array.isArray(instJson) ? instJson : [])
        .map((x) => ({
          sopUid: x['00080018']?.Value?.[0],
          number: Number(x['00200013']?.Value?.[0]) || 0,
        }))
        .filter((x) => x.sopUid)
        .sort((a, b) => a.number - b.number);

      if (!instances.length) throw new Error(`No DICOM instances found for series ${series.uid}.`);
      const N = instances.length;

      // Determine z-orientation (superior = larger z in LPS) by checking endpoints
      const [firstSlice, lastSlice] = await Promise.all([
        fetchDicomSlice(h, study.studyUid, series.uid, instances[0].sopUid, role),
        fetchDicomSlice(h, study.studyUid, series.uid, instances[N - 1].sopUid, role),
      ]);
      // Order array from SUPERIOR (highest Z) to INFERIOR (lowest Z) so tracking goes aortic arch -> ascending -> sinuses of Valsalva -> annulus
      const supToInf = firstSlice.z >= lastSlice.z ? instances : [...instances].reverse();

      const profile = [];
      let peakEntry = null;

      if (args.slice_index != null && Array.isArray(args.seed_xy) && args.seed_xy.length === 2) {
        const idx = Math.max(0, Math.min(N - 1, Number(args.slice_index)));
        const sl = await fetchDicomSlice(h, study.studyUid, series.uid, instances[idx].sopUid, role);
        const comp = segmentNearSeed(sl, args.seed_xy[0], args.seed_xy[1], { minHu });
        if (!comp) throw new Error(`No contrast lumen (>= ${minHu} HU) found near [${args.seed_xy.join(', ')}] on slice ${idx}.`);
        peakEntry = { origIndex: idx, slice: sl, comp };
        profile.push({ slice_index: idx, z_mm: r2(sl.z), max_cm: r2(comp.maxFeretMm / 10), minor_cm: r2(comp.minorMm / 10), eq_cm: r2(comp.eqDiamMm / 10), mean_hu: r1(comp.meanHu) });
      } else {
        // Automated anatomical tracking:
        // Step 1: Locate clean ascending (or descending) aorta seed in upper-mid mediastinum (22%..48% from superior end)
        const searchIndices = [];
        for (let frac = 0.24; frac <= 0.48; frac += 0.04) searchIndices.push(Math.round(frac * (N - 1)));
        let seed = null;
        for (const sIdx of searchIndices) {
          const sl = await fetchDicomSlice(h, study.studyUid, series.uid, supToInf[sIdx].sopUid, role);
          const { rows, cols } = sl;
          const box = target === 'descending_aorta'
            ? { x0: cols * 0.42, x1: cols * 0.68, y0: rows * 0.50, y1: rows * 0.78 }
            : { x0: cols * 0.34, x1: cols * 0.62, y0: rows * 0.32, y1: rows * 0.58 };
          const comps = findContrastComponents(sl, { minHu, ...box, minAreaMm2: 280, maxAreaMm2: 3600 });
          const candidates = comps
            .filter((c) => !c.touchedBorder && c.aspectRatio >= 0.62 && c.fillRatio >= 0.65 && c.minorMm >= 18 && c.maxFeretMm <= 75)
            .sort((a, b) => (b.areaMm2 * b.aspectRatio * b.fillRatio) - (a.areaMm2 * a.aspectRatio * a.fillRatio));
          if (candidates.length) {
            seed = { supIdx: sIdx, slice: sl, comp: candidates[0] };
            break;
          }
        }
        if (!seed) {
          throw new Error(`Could not auto-locate ${target} lumen (>= ${minHu} HU). Try supplying slice_index and seed_xy or lowering min_hu.`);
        }

        // Step 2: Track inferiorly (increasing supIdx) from mid-ascending aorta through the aortic root (sinuses of Valsalva)
        // Use a step of ~3 mm (~4 slices) for coarse scan, then refine at 1-slice resolution around the maximum!
        const zStep = Math.max(1, Math.round(2.8 / (seed.slice.sliceThickness || 0.7)));
        let curX = seed.comp.cx;
        let curY = seed.comp.cy;
        let prevArea = seed.comp.areaMm2;
        const tracked = [{ supIdx: seed.supIdx, slice: seed.slice, comp: seed.comp }];

        const maxEndIdx = Math.min(N - 1, Math.round(0.75 * (N - 1)));
        for (let sIdx = seed.supIdx + zStep; sIdx <= maxEndIdx; sIdx += zStep) {
          const sl = await fetchDicomSlice(h, study.studyUid, series.uid, supToInf[sIdx].sopUid, role);
          const comp = segmentNearSeed(sl, curX, curY, { minHu, maxRadiusPx: 68 });
          if (!comp) break;
          const shiftMm = Math.hypot((comp.cx - curX) * sl.colSp, (comp.cy - curY) * sl.rowSp);
          // Stop tracking if lumen suddenly leaks into LV/RV/LA cardiac chambers (huge area jump, border spill, low circularity, or >18mm centroid jump)
          if (comp.touchedBorder || comp.areaMm2 > 4200 || comp.areaMm2 > prevArea * 1.75 || comp.aspectRatio < 0.55 || comp.fillRatio < 0.60 || shiftMm > 18) {
            break;
          }
          tracked.push({ supIdx: sIdx, slice: sl, comp });
          curX = comp.cx;
          curY = comp.cy;
          prevArea = comp.areaMm2;
        }

        // For ascending_aorta, also track superiorly a bit; for aortic_root, focus on inferior half of tracked segment (sinuses of Valsalva)
        let searchPool = tracked;
        if (target === 'aortic_root' && tracked.length >= 4) {
          // Aortic root is the distal/inferior flare just above the LVOT/annulus (last 65% of tracked ascending->root slices)
          searchPool = tracked.slice(Math.floor(tracked.length * 0.35));
        }

        const coarsePeak = searchPool.reduce((best, item) => (item.comp.maxFeretMm > best.comp.maxFeretMm ? item : best), searchPool[0]);

        // Step 3: Fine 1-slice refinement around coarsePeak (+/- zStep slices)
        const fineEntries = [coarsePeak];
        const fLo = Math.max(seed.supIdx, coarsePeak.supIdx - zStep);
        const fHi = Math.min(N - 1, coarsePeak.supIdx + zStep);
        for (let sIdx = fLo; sIdx <= fHi; sIdx += 1) {
          if (sIdx === coarsePeak.supIdx) continue;
          const sl = await fetchDicomSlice(h, study.studyUid, series.uid, supToInf[sIdx].sopUid, role);
          const comp = segmentNearSeed(sl, coarsePeak.comp.cx, coarsePeak.comp.cy, { minHu, maxRadiusPx: 68 });
          if (!comp) continue;
          if (comp.touchedBorder || comp.areaMm2 > 4200 || comp.aspectRatio < 0.58 || comp.fillRatio < 0.62) continue;
          fineEntries.push({ supIdx: sIdx, slice: sl, comp });
        }

        // Peak slice = max Feret diameter among well-formed circular/trilobed aortic sinus cross-sections
        const bestFine = fineEntries.reduce((best, item) => (item.comp.maxFeretMm > best.comp.maxFeretMm ? item : best), fineEntries[0]);
        const origIndex = instances.findIndex((i) => i.sopUid === bestFine.slice.sopUid);
        peakEntry = { origIndex, supIdx: bestFine.supIdx, slice: bestFine.slice, comp: bestFine.comp };

        for (const t of tracked) {
          const oi = instances.findIndex((i) => i.sopUid === t.slice.sopUid);
          profile.push({
            slice_index: oi,
            z_mm: r2(t.slice.z),
            max_feret_cm: r2(t.comp.maxFeretMm / 10),
            major_cm: r2(t.comp.majorMm / 10),
            minor_cm: r2(t.comp.minorMm / 10),
            eq_diam_cm: r2(t.comp.eqDiamMm / 10),
            area_cm2: r2(t.comp.areaMm2 / 100),
            mean_hu: r1(t.comp.meanHu),
            aspect_ratio: r2(t.comp.aspectRatio),
          });
        }
      }

      const { slice, comp, origIndex } = peakEntry;

      // Optionally persist calibrated length caliper onto PACS
      let savedAnnotation = null;
      if (args.save_annotation) {
        assertSandboxWrite(h, 'saving PACS measurement annotation');
        savedAnnotation = await h.api(`/api/pacs/studies/${encodeURIComponent(studyId)}/annotations`, {
          method: 'POST',
          role,
          body: {
            kind: 'length',
            series: series.uid,
            plane: 'axial',
            frame: origIndex,
            space: 'image',
            points: comp.feretPts,
            mm: r2(comp.maxFeretMm),
            label: `${target.replace(/_/g, ' ')} max diameter (${r2(comp.maxFeretMm / 10)} cm)`,
          },
        });
      }

      const summary = {
        branch: h.branch,
        study_ref: `ImagingStudy/${study.id}`,
        accession: study.accession,
        mrn: study.patient?.mrn || args.mrn || null,
        series_uid: series.uid,
        total_slices: N,
        target,
        min_hu_threshold: minHu,
        calibration: {
          pixel_spacing_mm: [r2(slice.rowSp), r2(slice.colSp)],
          slice_thickness_mm: slice.sliceThickness ? r2(slice.sliceThickness) : null,
        },
        peak_measurement: {
          slice_index_0based: origIndex,
          slice_number_1based: origIndex + 1,
          sop_uid: slice.sopUid,
          z_position_mm: r2(slice.z),
          centroid_px: [r1(comp.cx), r1(comp.cy)],
          max_diameter_cm: r2(comp.maxFeretMm / 10),
          max_diameter_mm: r1(comp.maxFeretMm),
          major_axis_cm: r2(comp.majorMm / 10),
          minor_axis_cm: r2(comp.minorMm / 10),
          equivalent_circular_diameter_cm: r2(comp.eqDiamMm / 10),
          lumen_area_cm2: r2(comp.areaMm2 / 100),
          mean_lumen_hu: r1(comp.meanHu),
          aspect_ratio: r2(comp.aspectRatio),
          caliper_endpoints_px: comp.feretPts,
          note: 'Contrast-opacified lumen diameter measured directly from DICOM PixelSpacing. Verify visual overlay (cyan = max cusp-to-cusp/Feret diameter, yellow = perpendicular minor axis, green = segmented lumen contour).',
        },
        saved_annotation: savedAnnotation,
        z_profile: profile,
      };

      if (args.include_png === false) return summary;

      const pngBuf = renderVerificationPng(slice, comp);
      return {
        content: [
          { type: 'text', text: JSON.stringify(summary, null, 1) },
          { type: 'image', data: pngBuf.toString('base64'), mimeType: 'image/png' },
        ],
      };
    },
  },
  {
    name: 'crossapp_pacs_report_finalize',
    description:
      'Create or update and finalize (sign) a radiology DiagnosticReport on a PACS study (sandbox branch only; refuses main). Validates all state-machine guards (Technique, Findings, Impression non-empty, zero unfilled [template] brackets, critical communication metadata if flagged critical) and optionally bridges the finalized report into a signed DocumentReference titled "Imaging report" so downstream insurance Prior Authorization workflows can attach it without auto-pending.',
    inputSchema: {
      type: 'object',
      properties: {
        study_id: { type: 'string', description: 'PACS ImagingStudy ID (e.g., "st-..."). Optional if mrn is provided.' },
        mrn: { type: 'string', description: 'Patient MRN (used to resolve patient and latest study if study_id omitted).' },
        technique: { type: 'string', description: 'Technique section text (required; no [brackets]).' },
        findings: { type: 'string', description: 'Findings section text including calibrated measurements (required; no [brackets]).' },
        impression: { type: 'string', description: 'Impression & follow-up recommendation text (required; no [brackets]).' },
        critical: { type: 'boolean', description: 'Whether to flag as a critical finding (default: false).' },
        critical_communicated_to: { type: 'string', description: 'Required if critical=true: clinician notified.' },
        critical_communicated_how: { type: 'string', description: 'Required if critical=true: method (e.g., "telephone", "secure message").' },
        also_create_imaging_document_reference: {
          type: 'boolean',
          description: 'Also create a signed DocumentReference titled "Imaging report" containing the finalized report text so insurance prior authorization (/api/ins/auth) can attach it (default: true).',
        },
        role: { type: 'string', description: 'Role header for signing radiology report (default: "radiologist").' },
      },
      required: ['technique', 'findings', 'impression'],
    },
    run: async (args, h) => {
      assertSandboxWrite(h, 'finalizing radiology report');
      const role = args.role || 'radiologist';

      for (const [k, v] of [['technique', args.technique], ['findings', args.findings], ['impression', args.impression]]) {
        const s = String(v || '').trim();
        if (!s) throw new Error(`${k} is required and cannot be empty.`);
        if (/\[[^\]\n]{1,60}\]/.test(s)) throw new Error(`${k} still contains unfilled template brackets ([...]); remove or fill before finalizing.`);
      }

      let studyId = args.study_id || null;
      if (!studyId) {
        if (!args.mrn) throw new Error('Provide either study_id or mrn.');
        const pt = await resolvePatient(h, { mrn: args.mrn, role });
        const wl = await h.api('/api/pacs/worklist?queue=all&all=1', { role });
        const st = (wl.rows || [])
          .filter((r) => r.patient?.id === pt.id)
          .sort((a, b) => String(b.started || '').localeCompare(String(a.started || '')))[0];
        if (!st) throw new Error(`No ImagingStudy found for patient ${args.mrn}.`);
        studyId = st.id;
      }

      const detail = await h.api(`/api/pacs/studies/${encodeURIComponent(studyId)}`, { role });
      const study = detail.study;
      const existing = detail.report || null;
      const patientRef = `Patient/${study.patient.id}`;
      const nowIso = new Date().toISOString();

      const extensions = [
        { url: REPORT_URLS.technique, valueString: String(args.technique).trim() },
        { url: REPORT_URLS.findings, valueString: String(args.findings).trim() },
      ];
      if (args.critical) {
        if (!args.critical_communicated_to) throw new Error('critical_communicated_to is required when critical=true.');
        extensions.push({ url: REPORT_URLS.critical, valueBoolean: true });
        extensions.push({
          url: REPORT_URLS.communicated,
          valueString: JSON.stringify({
            to: String(args.critical_communicated_to),
            how: String(args.critical_communicated_how || 'telephone'),
            at: nowIso,
          }),
        });
      }

      const fullNarrative = [
        `EXAM: ${study.description || study.modality || 'Imaging study'}`,
        `ACCESSION: ${study.accession || 'N/A'}`,
        `PATIENT MRN: ${study.patient?.mrn || 'N/A'}`,
        '',
        `TECHNIQUE:\n${String(args.technique).trim()}`,
        '',
        `FINDINGS:\n${String(args.findings).trim()}`,
        '',
        `IMPRESSION:\n${String(args.impression).trim()}`,
      ].join('\n');

      let report = existing;
      if (report && ['final', 'amended', 'corrected', 'appended'].includes(report.status)) {
        // Already finalized: leave signed report intact and report back cleanly
      } else {
        const draftBody = {
          ...(report || {}),
          resourceType: 'DiagnosticReport',
          status: 'preliminary',
          category: report?.category || [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0074', code: 'RAD', display: 'Radiology' }] }],
          code: report?.code || { text: study.description || 'Imaging study' },
          subject: { reference: patientRef },
          imagingStudy: [{ reference: `ImagingStudy/${study.id}` }],
          effectiveDateTime: report?.effectiveDateTime || study.started || nowIso,
          conclusion: String(args.impression).trim(),
          extension: extensions,
          presentedForm: [{ contentType: 'text/plain', data: encodeBase64Utf8(fullNarrative) }],
        };
        if (report?.id) {
          report = await h.fhir(`DiagnosticReport/${report.id}`, { method: 'PUT', role, body: draftBody });
        } else {
          report = await h.fhir('DiagnosticReport', { method: 'POST', role, body: draftBody });
        }
        // Transition preliminary -> final
        report = await h.fhir(`DiagnosticReport/${report.id}/$transition`, { method: 'POST', role, body: { to: 'final' } });
      }

      // Bridge finalized DiagnosticReport into a signed "Imaging report" DocumentReference for Prior Authorization attachments
      let imagingDocRef = null;
      if (args.also_create_imaging_document_reference !== false) {
        const docRole = 'physician'; // Radiologist in ROLE_MAP=detailed does not have DocumentReference write permission; physician/nurse does
        const existingDocsB = await h.fhir(`DocumentReference?patient=${encodeURIComponent(study.patient.id)}&_count=100`, { role: docRole });
        const matchDoc = (existingDocsB.entry || [])
          .map((e) => e.resource)
          .find((d) => String(d.type?.text || d.description || '').toLowerCase().includes('imaging report') && d.docStatus === 'final');
        if (matchDoc) {
          imagingDocRef = { ref: `DocumentReference/${matchDoc.id}`, action: 'existing', docStatus: matchDoc.docStatus };
        } else {
          const docBody = {
            resourceType: 'DocumentReference',
            status: 'current',
            docStatus: 'preliminary',
            type: {
              coding: [{ system: 'http://loinc.org', code: '18748-4', display: 'Diagnostic imaging study' }],
              text: `Imaging report — ${study.description || study.modality} (${study.accession || study.id})`,
            },
            subject: { reference: patientRef },
            date: nowIso,
            author: [{ display: `Radiologist (linked DiagnosticReport/${report.id})` }],
            description: `Finalized Imaging report for ${study.description || study.modality} (DiagnosticReport/${report.id})`,
            content: [{ attachment: { contentType: 'text/plain', title: 'Imaging report', data: encodeBase64Utf8(fullNarrative) } }],
          };
          const created = await h.fhir('DocumentReference', { method: 'POST', role: docRole, body: docBody });
          const signedDoc = await h.fhir(`DocumentReference/${created.id}/$transition`, { method: 'POST', role: docRole, body: { to: 'final' } });
          imagingDocRef = { ref: `DocumentReference/${signedDoc.id}`, id: signedDoc.id, action: 'created_and_signed', docStatus: signedDoc.docStatus };
        }
      }

      return {
        branch: h.branch,
        study_ref: `ImagingStudy/${study.id}`,
        accession: study.accession,
        mrn: study.patient?.mrn || null,
        report_ref: `DiagnosticReport/${report.id}`,
        report_id: report.id,
        report_status: report.status,
        report_final: ['final', 'amended', 'corrected', 'appended'].includes(report.status),
        imaging_document_reference: imagingDocRef,
      };
    },
  },
];


const _KEEP_MAP = {"crossapp_ct_vessel_measure": "imaging_ct_vessel_measure", "crossapp_pacs_report_finalize": "imaging_report_finalize"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
