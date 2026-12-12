// 3D Quantitative Pulmonary Nodule Candidate Screener + Lung-Window Verification Sheet.
// Performs 3D aerated lung segmentation, 2D/3D compactness & vessel-rejection scoring,
// calibrated in-plane longest-diameter measurement, exact viewer slice_position_mm,
// DICOM-LPS patient left/right laterality, and zoomed lung-window visual verification crops.
import {
  resolveStudy, loadSeriesVolume, WINDOWS, frameToRgba,
  patientSideOfColumn, edgeLaterality, Canvas2D, mcpResult,
} from './_core.mjs';

const r1 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
const r2 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);

/** Fast 2D flood-fill of outside air (< -320 HU) from image border on downsampled (256x256) grid. */
function segmentLungSlice2D(hu, cols, rows, cs, rs) {
  const ds = cols >= 512 ? 2 : 1;
  const w = Math.floor(cols / ds);
  const h = Math.floor(rows / ds);
  const air = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const sy = y * ds;
    for (let x = 0; x < w; x += 1) {
      if (hu[sy * cols + x * ds] < -320) air[y * w + x] = 1;
    }
  }
  // Flood-fill outside air from all 4 edges
  const outside = new Uint8Array(w * h);
  const q = new Int32Array(w * h);
  let head = 0; let tail = 0;
  const seed = (x, y) => {
    const idx = y * w + x;
    if (air[idx] && !outside[idx]) { outside[idx] = 1; q[tail++] = idx; }
  };
  for (let x = 0; x < w; x += 1) { seed(x, 0); seed(x, h - 1); }
  for (let y = 0; y < h; y += 1) { seed(0, y); seed(w - 1, y); }
  while (head < tail) {
    const idx = q[head++];
    const x = idx % w; const y = (idx - x) / w;
    if (x > 0 && air[idx - 1] && !outside[idx - 1]) { outside[idx - 1] = 1; q[tail++] = idx - 1; }
    if (x < w - 1 && air[idx + 1] && !outside[idx + 1]) { outside[idx + 1] = 1; q[tail++] = idx + 1; }
    if (y > 0 && air[idx - w] && !outside[idx - w]) { outside[idx - w] = 1; q[tail++] = idx - w; }
    if (y < h - 1 && air[idx + w] && !outside[idx + w]) { outside[idx + w] = 1; q[tail++] = idx + w; }
  }

  // Internal air components -> keep lung-sized regions (>= 80 mm2)
  const internal = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i += 1) if (air[i] && !outside[i]) internal[i] = 1;

  const visited = new Uint8Array(w * h);
  const lung = new Uint8Array(w * h);
  const pxMm2 = (cs * ds) * (rs * ds);
  const minLungPx = Math.max(25, Math.round(120 / pxMm2));
  let lungPxTotal = 0;
  let sumX = 0;

  for (let i = 0; i < w * h; i += 1) {
    if (!internal[i] || visited[i]) continue;
    head = 0; tail = 0;
    visited[i] = 1; q[tail++] = i;
    while (head < tail) {
      const cur = q[head++];
      const x = cur % w; const y = (cur - x) / w;
      if (x > 0 && internal[cur - 1] && !visited[cur - 1]) { visited[cur - 1] = 1; q[tail++] = cur - 1; }
      if (x < w - 1 && internal[cur + 1] && !visited[cur + 1]) { visited[cur + 1] = 1; q[tail++] = cur + 1; }
      if (y > 0 && internal[cur - w] && !visited[cur - w]) { visited[cur - w] = 1; q[tail++] = cur - w; }
      if (y < h - 1 && internal[cur + w] && !visited[cur + w]) { visited[cur + w] = 1; q[tail++] = cur + w; }
    }
    if (tail >= minLungPx) {
      for (let k = 0; k < tail; k += 1) {
        const idx = q[k];
        lung[idx] = 1;
        sumX += idx % w;
      }
      lungPxTotal += tail;
    }
  }
  if (!lungPxTotal) return { closedLung: null, lungAreaMm2: 0, midlineX: cols / 2, ds, w, h };

  // Morphological closing (~6 mm radius) to enclose solid intrapulmonary nodules & vessels inside lung mask
  const closeR = Math.max(2, Math.min(8, Math.round(6.0 / (cs * ds))));
  const closed = morphCloseDisk(lung, w, h, closeR);
  // Also fill interior holes completely (flood-fill background of closed mask)
  const bg = new Uint8Array(w * h);
  head = 0; tail = 0;
  const seedBg = (x, y) => {
    const idx = y * w + x;
    if (!closed[idx] && !bg[idx]) { bg[idx] = 1; q[tail++] = idx; }
  };
  for (let x = 0; x < w; x += 1) { seedBg(x, 0); seedBg(x, h - 1); }
  for (let y = 0; y < h; y += 1) { seedBg(0, y); seedBg(w - 1, y); }
  while (head < tail) {
    const cur = q[head++];
    const x = cur % w; const y = (cur - x) / w;
    if (x > 0 && !closed[cur - 1] && !bg[cur - 1]) { bg[cur - 1] = 1; q[tail++] = cur - 1; }
    if (x < w - 1 && !closed[cur + 1] && !bg[cur + 1]) { bg[cur + 1] = 1; q[tail++] = cur + 1; }
    if (y > 0 && !closed[cur - w] && !bg[cur - w]) { bg[cur - w] = 1; q[tail++] = cur - w; }
    if (y < h - 1 && !closed[cur + w] && !bg[cur + w]) { bg[cur + w] = 1; q[tail++] = cur + w; }
  }
  for (let i = 0; i < w * h; i += 1) closed[i] = bg[i] ? 0 : 1;

  // Erode 1 step at ds resolution to avoid pleural/mediastinal wall edge strip
  const inner = morphErode1(closed, w, h);
  return {
    closedLung: inner,
    rawLung: closed,
    lungAreaMm2: lungPxTotal * pxMm2,
    midlineX: (sumX / lungPxTotal) * ds,
    ds, w, h,
  };
}

function morphDilateSep(mask, w, h, r) {
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const rowOff = y * w;
    let cnt = 0;
    for (let x = 0; x <= Math.min(w - 1, r); x += 1) cnt += mask[rowOff + x];
    for (let x = 0; x < w; x += 1) {
      if (cnt > 0) tmp[rowOff + x] = 1;
      if (x - r >= 0) cnt -= mask[rowOff + x - r];
      if (x + r + 1 < w) cnt += mask[rowOff + x + r + 1];
    }
  }
  for (let x = 0; x < w; x += 1) {
    let cnt = 0;
    for (let y = 0; y <= Math.min(h - 1, r); y += 1) cnt += tmp[y * w + x];
    for (let y = 0; y < h; y += 1) {
      if (cnt > 0) out[y * w + x] = 1;
      if (y - r >= 0) cnt -= tmp[(y - r) * w + x];
      if (y + r + 1 < h) cnt += tmp[(y + r + 1) * w + x];
    }
  }
  return out;
}

function morphErodeSep(mask, w, h, r) {
  const inv = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i += 1) inv[i] = mask[i] ? 0 : 1;
  const dil = morphDilateSep(inv, w, h, r);
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i += 1) out[i] = dil[i] ? 0 : 1;
  return out;
}

function morphCloseDisk(mask, w, h, r) {
  return morphErodeSep(morphDilateSep(mask, w, h, r), w, h, r);
}

function morphErode1(mask, w, h) {
  const out = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y += 1) {
    const r = y * w;
    for (let x = 1; x < w - 1; x += 1) {
      const i = r + x;
      if (mask[i] && mask[i - 1] && mask[i + 1] && mask[i - w] && mask[i + w]) out[i] = 1;
    }
  }
  return out;
}

/** Measure exact longest chord and perpendicular short axis of a 2D pixel list in mm. */
function measureBlobGeometry(xs, ys, cs, rs) {
  const n = xs.length;
  if (!n) return { longestMm: 0, shortMm: 0, eqDiamMm: 0, areaMm2: 0, circularity: 0, aspect: 99 };
  const areaMm2 = n * cs * rs;
  const eqDiamMm = 2 * Math.sqrt(areaMm2 / Math.PI);

  // Extract boundary pixels (or subsample if huge)
  let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity;
  let sx = 0; let sy = 0;
  for (let i = 0; i < n; i += 1) {
    const x = xs[i]; const y = ys[i];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    sx += x; sy += y;
  }
  const cx = sx / n; const cy = sy / n;
  const bw = maxX - minX + 1; const bh = maxY - minY + 1;
  const grid = new Uint8Array(bw * bh);
  for (let i = 0; i < n; i += 1) grid[(ys[i] - minY) * bw + (xs[i] - minX)] = 1;

  const bpts = [];
  for (let i = 0; i < n; i += 1) {
    const lx = xs[i] - minX; const ly = ys[i] - minY;
    const edge = lx === 0 || ly === 0 || lx === bw - 1 || ly === bh - 1
      || !grid[ly * bw + lx - 1] || !grid[ly * bw + lx + 1]
      || !grid[(ly - 1) * bw + lx] || !grid[(ly + 1) * bw + lx];
    if (edge) bpts.push([xs[i], ys[i]]);
  }
  const perimMm = bpts.length * ((cs + rs) / 2);
  const circularity = perimMm > 0 ? Math.min(1, (4 * Math.PI * areaMm2) / (perimMm * perimMm)) : 0;

  // Subsample boundary if very large for O(K^2) max-chord
  const step = Math.max(1, Math.floor(bpts.length / 180));
  const sub = [];
  for (let i = 0; i < bpts.length; i += step) sub.push(bpts[i]);

  let bestD2 = 0; let pa = sub[0] || [cx, cy]; let pb = pa;
  for (let i = 0; i < sub.length; i += 1) {
    for (let j = i + 1; j < sub.length; j += 1) {
      const dx = (sub[j][0] - sub[i][0]) * cs;
      const dy = (sub[j][1] - sub[i][1]) * rs;
      const d2 = dx * dx + dy * dy;
      if (d2 > bestD2) { bestD2 = d2; pa = sub[i]; pb = sub[j]; }
    }
  }
  const longestMm = Math.sqrt(bestD2) + ((cs + rs) / 2); // pixel-center to outer-edge correction (~1 px)
  // Perpendicular extent
  let shortMm = eqDiamMm;
  if (bestD2 > 1e-6) {
    const ux = ((pb[0] - pa[0]) * cs) / Math.sqrt(bestD2);
    const uy = ((pb[1] - pa[1]) * rs) / Math.sqrt(bestD2);
    const vx = -uy; const vy = ux;
    let pMin = Infinity; let pMax = -Infinity;
    for (let i = 0; i < sub.length; i += 1) {
      const proj = (sub[i][0] * cs) * vx + (sub[i][1] * rs) * vy;
      if (proj < pMin) pMin = proj;
      if (proj > pMax) pMax = proj;
    }
    shortMm = (pMax - pMin) + ((cs + rs) / 2);
  }
  const aspect = shortMm > 0 ? longestMm / shortMm : 99;
  return {
    cx, cy, minX, minY, maxX, maxY,
    areaMm2, eqDiamMm, longestMm, shortMm, circularity, aspect,
    p1: pa, p2: pb,
  };
}

const _rawTools = [
  {
    name: 'imaging_ct_nodule_screen',
    description:
      'Quantitative 3D lung nodule candidate screening aid for chest CTs. Segments 3D aerated lungs, detects intrapulmonary soft-tissue/part-solid/ground-glass nodule candidates >= min_diameter_mm (default 3.0 mm), scores compactness vs tubular vessels, computes calibrated longest_diameter_mm, short_axis_mm, exact PACS viewer slice_position_mm, DICOM-LPS anatomical side (left/right), and returns a zoomed Lung-window verification contact sheet so you visually confirm true nodules vs vessels before reporting or saving key images.',
    inputSchema: {
      type: 'object',
      properties: {
        study_id: { type: 'string', description: 'ImagingStudy ID (provide study_id, mrn, or accession).' },
        mrn: { type: 'string', description: 'Patient MRN.' },
        accession: { type: 'string', description: 'Study accession.' },
        series_uid: { type: 'string', description: 'Optional SeriesInstanceUID.' },
        min_diameter_mm: { type: 'number', description: 'Minimum longest in-plane diameter in mm (default 3.0).' },
        max_diameter_mm: { type: 'number', description: 'Maximum longest in-plane diameter in mm (default 40.0).' },
        hu_threshold: { type: 'number', description: 'HU threshold for candidate voxels inside lung (default -450 for solid/part-solid; use -650 to include ground-glass).' },
        max_candidates: { type: 'integer', description: 'Maximum ranked candidates to return and render in the verification grid (default 16, max 25).' },
        crop_mm: { type: 'number', description: 'Field of view in mm for each zoomed Lung-window verification tile (default 50).' },
      },
    },
    run: async (args, h) => {
      const study = await resolveStudy(h, { study_id: args.study_id, mrn: args.mrn, accession: args.accession, modality: args.study_id || args.accession ? undefined : 'CT' });
      const vol = await loadSeriesVolume(h, study, args.series_uid || null);
      const cols = vol.columns; const rows = vol.rows;
      const cs = vol.columnSpacing || 0.7; const rs = vol.rowSpacing || 0.7;
      const zSp = vol.zSpacing || 1.0;
      const minDiam = Number(args.min_diameter_mm) || 3.0;
      const maxDiam = Number(args.max_diameter_mm) || 40.0;
      const huThresh = Number.isFinite(Number(args.hu_threshold)) ? Number(args.hu_threshold) : -450;
      const maxCand = Math.min(Math.max(Number(args.max_candidates) || 16, 1), 25);

      const sliceBlobs = [];
      let lungSlices = [];
      let sumMidX = 0; let midCount = 0;

      // Pass 1: per-slice lung segmentation + 2D intrapulmonary candidate blob extraction
      const huBuf = new Float32Array(cols * rows);
      const candMask = new Uint8Array(cols * rows);
      const vis = new Uint8Array(cols * rows);
      const q = new Int32Array(cols * rows);

      const minBlobPx = Math.max(4, Math.floor((Math.PI * ((minDiam * 0.65) / 2) ** 2) / (cs * rs)));
      const maxBlobPx = Math.ceil((Math.PI * ((maxDiam * 1.1) / 2) ** 2) / (cs * rs));

      for (let zi = 0; zi < vol.slices.length; zi += 1) {
        const s = vol.slices[zi];
        const f = s.frame; const sl = s.meta.slope ?? 1; const ic = s.meta.intercept ?? 0;
        for (let i = 0; i < cols * rows; i += 1) huBuf[i] = f[i] * sl + ic;

        const seg = segmentLungSlice2D(huBuf, cols, rows, cs, rs);
        if (!seg.closedLung || seg.lungAreaMm2 < 400) continue;
        lungSlices.push(zi);
        sumMidX += seg.midlineX; midCount += 1;

        candMask.fill(0);
        vis.fill(0);
        const { closedLung, ds, w: lw, h: lh } = seg;

        // Mark high-HU pixels inside closed lung mask
        for (let y = 1; y < rows - 1; y += 1) {
          const ly = Math.min(lh - 1, Math.floor(y / ds));
          const lRow = ly * lw;
          const rOff = y * cols;
          for (let x = 1; x < cols - 1; x += 1) {
            if (!closedLung[lRow + Math.min(lw - 1, Math.floor(x / ds))]) continue;
            if (huBuf[rOff + x] >= huThresh) candMask[rOff + x] = 1;
          }
        }

        // Light 1-px erosion for core separation of thin vessel attachments, while measuring on full candMask
        const coreMask = morphErode1(candMask, cols, rows);

        // Extract 2D connected components from candMask that contain >=1 core pixel (rejects 1-px streaks)
        const blobsOnSlice = [];
        for (let i = 0; i < cols * rows; i += 1) {
          if (!candMask[i] || vis[i]) continue;
          let head = 0; let tail = 0;
          vis[i] = 1; q[tail++] = i;
          let hasCore = false;
          let huSum = 0; let huMax = -2000;
          while (head < tail) {
            const cur = q[head++];
            if (coreMask[cur]) hasCore = true;
            const v = huBuf[cur]; huSum += v; if (v > huMax) huMax = v;
            const x = cur % cols; const y = (cur - x) / cols;
            if (x > 0 && candMask[cur - 1] && !vis[cur - 1]) { vis[cur - 1] = 1; q[tail++] = cur - 1; }
            if (x < cols - 1 && candMask[cur + 1] && !vis[cur + 1]) { vis[cur + 1] = 1; q[tail++] = cur + 1; }
            if (y > 0 && candMask[cur - cols] && !vis[cur - cols]) { vis[cur - cols] = 1; q[tail++] = cur - cols; }
            if (y < rows - 1 && candMask[cur + cols] && !vis[cur + cols]) { vis[cur + cols] = 1; q[tail++] = cur + cols; }
          }
          if (!hasCore || tail < minBlobPx || tail > maxBlobPx) continue;

          const xs = new Int32Array(tail);
          const ys = new Int32Array(tail);
          for (let k = 0; k < tail; k += 1) {
            const idx = q[k];
            xs[k] = idx % cols;
            ys[k] = (idx - xs[k]) / cols;
          }
          const geom = measureBlobGeometry(xs, ys, cs, rs);
          // Reject obvious long linear vessels/fissures in-plane
          if (geom.aspect > 3.2 || geom.circularity < 0.22) continue;
          if (geom.longestMm < minDiam * 0.8 || geom.longestMm > maxDiam) continue;

          // Check surrounding parenchyma: count how much of a ring 3-6 mm around blob is aerated lung (<-400 HU)
          const ringR1 = Math.max(2, Math.round(geom.eqDiamMm / (2 * cs)) + 2);
          const ringR2 = ringR1 + Math.max(2, Math.round(3.5 / cs));
          let ringTotal = 0; let ringAir = 0;
          for (let a = 0; a < 24; a += 1) {
            const ang = (2 * Math.PI * a) / 24;
            for (const rr of [ringR1, ringR2]) {
              const rx = Math.round(geom.cx + Math.cos(ang) * rr);
              const ry = Math.round(geom.cy + Math.sin(ang) * rr);
              if (rx < 0 || ry < 0 || rx >= cols || ry >= rows) continue;
              ringTotal += 1;
              if (huBuf[ry * cols + rx] < -450) ringAir += 1;
            }
          }
          const airSurround = ringTotal > 0 ? ringAir / ringTotal : 0;
          // Exclude mediastinal/chest-wall bleed-throughs with almost no lung surround
          if (airSurround < 0.35) continue;

          blobsOnSlice.push({
            zi,
            cx: geom.cx, cy: geom.cy,
            minX: geom.minX, minY: geom.minY, maxX: geom.maxX, maxY: geom.maxY,
            areaMm2: geom.areaMm2, eqDiamMm: geom.eqDiamMm,
            longestMm: geom.longestMm, shortMm: geom.shortMm,
            circularity: geom.circularity, aspect: geom.aspect,
            p1: geom.p1, p2: geom.p2,
            meanHu: huSum / tail, maxHu: huMax,
            airSurround,
          });
        }
        if (blobsOnSlice.length) sliceBlobs.push({ zi, blobs: blobsOnSlice });
      }

      const globalMidX = midCount ? sumMidX / midCount : cols / 2;
      const lungZMin = lungSlices.length ? lungSlices[0] : 0;
      const lungZMax = lungSlices.length ? lungSlices[lungSlices.length - 1] : vol.slices.length - 1;

      // Pass 2: Link 2D blobs across consecutive slices into 3D candidate objects
      const tracks = [];
      for (const { zi, blobs } of sliceBlobs) {
        for (const b of blobs) {
          let bestTrack = null;
          let bestDist = Infinity;
          for (const tr of tracks) {
            if (zi - tr.lastZi > 2 || zi === tr.lastZi) continue;
            const last = tr.blobs[tr.blobs.length - 1];
            const distMm = Math.hypot((b.cx - last.cx) * cs, (b.cy - last.cy) * rs);
            const maxLink = Math.max(4.5, (b.longestMm + last.longestMm) * 0.45);
            if (distMm <= maxLink && distMm < bestDist) {
              bestDist = distMm;
              bestTrack = tr;
            }
          }
          if (bestTrack) {
            bestTrack.blobs.push(b);
            bestTrack.lastZi = zi;
          } else {
            tracks.push({ firstZi: zi, lastZi: zi, blobs: [b] });
          }
        }
      }

      // Pass 3: Score & filter 3D candidates
      const candidates = [];
      for (const tr of tracks) {
        // Peak slice = largest area slice in the 3D track
        let peak = tr.blobs[0];
        let volMm3 = 0;
        let maxAir = 0;
        for (const b of tr.blobs) {
          if (b.areaMm2 > peak.areaMm2) peak = b;
          volMm3 += b.areaMm2 * zSp;
          if (b.airSurround > maxAir) maxAir = b.airSurround;
        }
        if (peak.longestMm < minDiam || peak.longestMm > maxDiam) continue;
        const zSpanSlices = tr.lastZi - tr.firstZi + 1;
        const zSpanMm = zSpanSlices * zSp;
        // True nodules are bounded in Z relative to in-plane diameter (vertical vessels span many slices at ~4mm!)
        const zRatio = zSpanMm / Math.max(3.0, peak.longestMm);
        if (zRatio > 3.0 && zSpanMm > 15) continue;

        // Check XY drift across z-span (oblique vessels drift significantly in XY across slices!)
        const firstB = tr.blobs[0]; const lastB = tr.blobs[tr.blobs.length - 1];
        const xyDriftMm = Math.hypot((lastB.cx - firstB.cx) * cs, (lastB.cy - firstB.cy) * rs);
        const driftPerMmZ = zSpanMm > zSp ? xyDriftMm / zSpanMm : 0;

        // Composite nodule likelihood score (higher = more compact, isolated, spherical, well-sized)
        const sizeScore = Math.min(1.5, peak.longestMm / 8.0);
        const circScore = peak.circularity;
        const surroundScore = peak.airSurround;
        const zCompactScore = zSpanSlices === 1 && zSp < 2.0 ? 0.55 : Math.max(0.2, 1.2 - Math.abs(zRatio - 0.85) * 0.5);
        const driftPenalty = Math.max(0.3, 1.0 - driftPerMmZ * 0.35);
        const huBonus = peak.meanHu > -300 ? 1.15 : 0.9;
        const score = sizeScore * circScore * surroundScore * zCompactScore * driftPenalty * huBonus;

        const slice = vol.slices[peak.zi];
        const side = patientSideOfColumn(peak.cx, globalMidX, vol.iop);
        const zFrac = lungZMax > lungZMin ? (peak.zi - lungZMin) / (lungZMax - lungZMin) : 0.5;
        // Note: IPP[2] ascending means higher zi = more superior (upper lobe), lower zi = lower lobe
        const zone = zFrac > 0.66 ? 'upper' : zFrac > 0.33 ? 'mid' : 'lower';
        const attenClass = peak.maxHu > 200 && peak.meanHu > 100 ? 'calcified'
          : peak.meanHu > -150 ? 'solid'
          : peak.meanHu > -450 ? 'part-solid'
          : 'ground-glass';

        candidates.push({
          score,
          frame_index: slice.frameIndex,
          viewer_image_number: slice.viewerImageNumber,
          slice_position_mm: slice.slicePositionMm,
          side,
          zone,
          longest_diameter_mm: r1(peak.longestMm),
          short_axis_mm: r1(peak.shortMm),
          equivalent_diameter_mm: r1(peak.eqDiamMm),
          volume_mm3: r1(volMm3),
          z_span_mm: r1(zSpanMm),
          slices_spanned: zSpanSlices,
          mean_hu: Math.round(peak.meanHu),
          max_hu: Math.round(peak.maxHu),
          attenuation_class: attenClass,
          circularity: r2(peak.circularity),
          air_surround_fraction: r2(peak.airSurround),
          centroid_px: [Math.round(peak.cx), Math.round(peak.cy)],
          axis_endpoints_px: [peak.p1, peak.p2],
          bbox_px: [peak.minX, peak.minY, peak.maxX, peak.maxY],
        });
      }

      candidates.sort((a, b) => b.score - a.score);
      const top = candidates.slice(0, maxCand).map((c, idx) => ({
        candidate_id: idx + 1,
        ...c,
        nodule_score: r2(c.score),
      }));
      for (const c of top) delete c.score;

      // Render zoomed Lung-window verification contact sheet
      const pngs = [];
      if (top.length) {
        const colsGrid = Math.ceil(Math.sqrt(top.length));
        const rowsGrid = Math.ceil(top.length / colsGrid);
        const tilePx = top.length <= 9 ? 256 : 210;
        const hdrH = 26;
        const pad = 5;
        const topBanner = 22;
        const cropMm = Math.max(25, Math.min(120, Number(args.crop_mm) || 50));
        const halfPx = Math.max(18, Math.round((cropMm / 2) / cs));
        const lat = edgeLaterality(vol.iop);
        const lungWin = WINDOWS.lung;

        const canvas = new Canvas2D(colsGrid * (tilePx + pad) + pad, topBanner + rowsGrid * (tilePx + hdrH + pad) + pad, [10, 14, 22, 255]);
        canvas.fillRect(0, 0, canvas.width, topBanner, [20, 28, 42, 255]);
        canvas.drawText(6, 7, `${study.patient?.mrn || study.id} | LUNG NODULE CANDIDATES (W1500 L-600) FOV:${cropMm}MM | ${lat.imageLeft}-IMG-${lat.imageRight}`, [220, 235, 255, 255], { bg: null });

        for (let i = 0; i < top.length; i += 1) {
          const c = top[i];
          const s = vol.slices[c.frame_index];
          const rgba = frameToRgba(s.frame, s.meta, lungWin);
          const gx = i % colsGrid; const gy = Math.floor(i / colsGrid);
          const x0 = pad + gx * (tilePx + pad);
          const y0 = topBanner + pad + gy * (tilePx + hdrH + pad);

          const [cx, cy] = c.centroid_px;
          const sidePx = Math.min(halfPx * 2, Math.min(cols, rows));
          const sx0 = Math.max(0, Math.min(cols - sidePx, Math.round(cx - sidePx / 2)));
          const sy0 = Math.max(0, Math.min(rows - sidePx, Math.round(cy - sidePx / 2)));

          canvas.fillRect(x0, y0, tilePx, hdrH, [24, 34, 48, 255]);
          const locStr = c.slice_position_mm != null ? `${c.slice_position_mm.toFixed(1)}` : '?';
          canvas.drawText(x0 + 4, y0 + 3, `#${c.candidate_id} ${c.side[0].toUpperCase()} ${c.longest_diameter_mm}MM ${c.attenuation_class.slice(0, 5)}`, [255, 230, 110, 255], { bg: null });
          canvas.drawText(x0 + 4, y0 + 14, `LOC:${locStr}MM F:${c.frame_index} Z:${c.z_span_mm}MM`, [170, 225, 255, 255], { bg: null });

          canvas.blitRgba(rgba, cols, rows, x0, y0 + hdrH, tilePx, tilePx, { srcRect: { x: sx0, y: sy0, w: sidePx, h: sidePx } });

          // Draw subtle open corner box around candidate (never obscuring the nodule pixels!)
          const bx0 = x0 + ((c.bbox_px[0] - sx0) / sidePx) * tilePx - 6;
          const by0 = y0 + hdrH + ((c.bbox_px[1] - sy0) / sidePx) * tilePx - 6;
          const bx1 = x0 + ((c.bbox_px[2] - sx0) / sidePx) * tilePx + 6;
          const by1 = y0 + hdrH + ((c.bbox_px[3] - sy0) / sidePx) * tilePx + 6;
          const colBox = [60, 255, 140, 220];
          const arm = 7;
          canvas.drawLine(bx0, by0, bx0 + arm, by0, colBox, 1); canvas.drawLine(bx0, by0, bx0, by0 + arm, colBox, 1);
          canvas.drawLine(bx1, by0, bx1 - arm, by0, colBox, 1); canvas.drawLine(bx1, by0, bx1, by0 + arm, colBox, 1);
          canvas.drawLine(bx0, by1, bx0 + arm, by1, colBox, 1); canvas.drawLine(bx0, by1, bx0, by1 - arm, colBox, 1);
          canvas.drawLine(bx1, by1, bx1 - arm, by1, colBox, 1); canvas.drawLine(bx1, by1, bx1, by1 - arm, colBox, 1);

          // 10mm scale bar at bottom-left of tile
          const barPx = (10 / cs) * (tilePx / sidePx);
          canvas.drawLine(x0 + 6, y0 + hdrH + tilePx - 8, x0 + 6 + barPx, y0 + hdrH + tilePx - 8, [100, 240, 255, 255], 2);
        }
        pngs.push(canvas.toPng());
      }

      return mcpResult({
        branch: h.branch,
        study_id: study.id,
        provenance: `ImagingStudy/${study.id}`,
        patient_mrn: study.patient?.mrn || null,
        series_uid: vol.seriesUid,
        slice_count: vol.slices.length,
        lung_slices_segmented: lungSlices.length,
        pixel_spacing_mm: { row: rs, column: cs },
        z_spacing_mm: r2(zSp),
        parameters: { min_diameter_mm: minDiam, max_diameter_mm: maxDiam, hu_threshold: huThresh },
        total_candidates_detected: candidates.length,
        candidates_shown: top.length,
        candidates: top,
        clinical_safety_note:
          'Automated 3D CAD candidate screening aid only — NOT an autonomous diagnosis. Visually verify each candidate crop (and adjacent slices via imaging_ct_volume_index / imaging_ct_slice_inspect) to distinguish true nodules from vessel bifurcations, focal atelectasis, pleural plaques, or scars, and survey lung windows for pure ground-glass or juxtapleural nodules that may sit below threshold.',
      }, pngs);
    },
  },
];


const _KEEP_MAP = {"imaging_ct_nodule_screen": "imaging_ct_nodule_screen"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
