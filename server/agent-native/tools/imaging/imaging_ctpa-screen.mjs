// CTPA Vascular, Cardiopulmonary, Automated Pleural Effusion (~1 cm2 ROI HU),
// and Extrapulmonary / Metastatic Multi-Window Screening Pack.
import {
  resolveStudy, loadSeriesVolume, WINDOWS, frameToRgba,
  patientSideOfColumn, edgeLaterality, Canvas2D, mcpResult,
} from './_core.mjs';

const r1 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
const r2 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);

/** Compute per-slice thoracic profiles (lung air, central vascular contrast, body bbox) on 4x strided grid. */
function profileThorax(vol) {
  const cols = vol.columns; const rows = vol.rows;
  const cs = vol.columnSpacing || 0.7; const rs = vol.rowSpacing || 0.7;
  const stride = 4;
  const stepAreaMm2 = (cs * stride) * (rs * stride);
  const profiles = [];
  let bodyMinX = cols; let bodyMaxX = 0; let bodyMinY = rows; let bodyMaxY = 0;

  for (let zi = 0; zi < vol.slices.length; zi += 1) {
    const s = vol.slices[zi];
    const f = s.frame; const sl = s.meta.slope ?? 1; const ic = s.meta.intercept ?? 0;
    let lungPts = 0; let contrastPts = 0; let contrastVals = [];
    let sMinX = cols; let sMaxX = 0; let sMinY = rows; let sMaxY = 0;
    for (let y = 0; y < rows; y += stride) {
      const rOff = y * cols;
      for (let x = 0; x < cols; x += stride) {
        const hu = f[rOff + x] * sl + ic;
        if (hu > -300) {
          if (x < sMinX) sMinX = x; if (x > sMaxX) sMaxX = x;
          if (y < sMinY) sMinY = y; if (y > sMaxY) sMaxY = y;
        }
        // Interior thoracic box check for lung & central contrast
        if (x > cols * 0.12 && x < cols * 0.88 && y > rows * 0.12 && y < rows * 0.88) {
          if (hu > -960 && hu < -380) lungPts += 1;
          if (x > cols * 0.28 && x < cols * 0.72 && y > rows * 0.22 && y < rows * 0.72) {
            if (hu >= 150 && hu <= 750) { contrastPts += 1; contrastVals.push(hu); }
          }
        }
      }
    }
    if (sMaxX > sMinX) {
      bodyMinX = Math.min(bodyMinX, sMinX); bodyMaxX = Math.max(bodyMaxX, sMaxX);
      bodyMinY = Math.min(bodyMinY, sMinY); bodyMaxY = Math.max(bodyMaxY, sMaxY);
    }
    contrastVals.sort((a, b) => a - b);
    const p90Contrast = contrastVals.length ? contrastVals[Math.floor(contrastVals.length * 0.9)] : null;
    profiles.push({
      zi,
      lungAreaMm2: lungPts * stepAreaMm2,
      contrastPts,
      p90Contrast,
    });
  }

  // Find lung z-span (slices with lungAreaMm2 >= 1800 mm2)
  const lungIdx = profiles.filter((p) => p.lungAreaMm2 >= 1800).map((p) => p.zi);
  const lungLo = lungIdx.length ? lungIdx[0] : Math.floor(vol.slices.length * 0.15);
  const lungHi = lungIdx.length ? lungIdx[lungIdx.length - 1] : Math.floor(vol.slices.length * 0.85);
  const lungSpan = Math.max(1, lungHi - lungLo);

  // Peak contrast z (typically main PA / left atrium / aortic arch)
  const midProfiles = profiles.slice(Math.floor(lungLo + lungSpan * 0.25), Math.ceil(lungLo + lungSpan * 0.8));
  let peakContrastHu = null;
  let peakContrastZi = Math.round(lungLo + lungSpan * 0.55);
  let bestScore = -1;
  for (const p of midProfiles) {
    const sc = p.contrastPts * (p.p90Contrast || 0);
    if (sc > bestScore) { bestScore = sc; peakContrastZi = p.zi; peakContrastHu = p.p90Contrast; }
  }

  if (bodyMaxX <= bodyMinX) { bodyMinX = 0; bodyMaxX = cols - 1; bodyMinY = 0; bodyMaxY = rows - 1; }
  return {
    lungLo, lungHi, lungSpan,
    paRange: [Math.max(0, Math.round(lungLo + lungSpan * 0.38)), Math.min(vol.slices.length - 1, Math.round(lungLo + lungSpan * 0.78))],
    cardiacRange: [Math.max(0, Math.round(lungLo + lungSpan * 0.14)), Math.min(vol.slices.length - 1, Math.round(lungLo + lungSpan * 0.48))],
    abdomenRange: [0, Math.min(vol.slices.length - 1, Math.round(lungLo + lungSpan * 0.22))],
    peakContrastZi,
    peakContrastHu: r1(peakContrastHu),
    bodyBbox: { x: bodyMinX, y: bodyMinY, w: bodyMaxX - bodyMinX + 1, h: bodyMaxY - bodyMinY + 1 },
  };
}

/**
 * Scan posterior/dependent thoracic hemithoraces for pleural effusion fluid pockets (-20 to +70 HU)
 * and place a calibrated ~1.0 cm2 circular ROI in the deepest homogeneous fluid region on each side.
 */
function detectPleuralEffusions(vol, prof) {
  const cols = vol.columns; const rows = vol.rows;
  const cs = vol.columnSpacing || 0.7; const rs = vol.rowSpacing || 0.7;
  const targetAreaCm2 = 1.0;
  const radMm = Math.sqrt((targetAreaCm2 * 100) / Math.PI); // 5.642 mm
  const rxPx = radMm / cs;
  const ryPx = radMm / rs;

  // Sample every ~4 mm in the lower 65% of lung span
  const stepZ = Math.max(1, Math.round(4.0 / (vol.zSpacing || 1)));
  const zStart = Math.max(0, prof.lungLo);
  const zEnd = Math.min(vol.slices.length - 1, Math.round(prof.lungLo + prof.lungSpan * 0.65));

  const bestBySide = { left: null, right: null };
  const midX = prof.bodyBbox.x + prof.bodyBbox.w / 2;
  const postStartY = Math.round(prof.bodyBbox.y + prof.bodyBbox.h * 0.42);
  const postEndY = Math.min(rows - Math.ceil(ryPx) - 2, Math.round(prof.bodyBbox.y + prof.bodyBbox.h * 0.88));

  for (let zi = zStart; zi <= zEnd; zi += stepZ) {
    const s = vol.slices[zi];
    const f = s.frame; const sl = s.meta.slope ?? 1; const ic = s.meta.intercept ?? 0;

    // Build quick 2D fluid-candidate + air masks on full slice
    // A genuine pleural effusion sits posterior/lateral to aerated lung (there should be aerated lung anterior to it or on the same hemithorax)
    const fluid = new Uint8Array(cols * rows);
    let lungLeft = 0; let lungRight = 0;
    for (let y = prof.bodyBbox.y; y < postEndY; y += 2) {
      const rOff = y * cols;
      for (let x = prof.bodyBbox.x; x < prof.bodyBbox.x + prof.bodyBbox.w; x += 2) {
        const hu = f[rOff + x] * sl + ic;
        if (hu < -380 && hu > -960) {
          const side = patientSideOfColumn(x, midX, vol.iop);
          if (side === 'left') lungLeft += 1; else lungRight += 1;
        }
      }
    }
    if (lungLeft + lungRight < 60) continue;

    // Scan posterior hemithorax with a stride of 4 px for candidate 1 cm2 ROI centers
    const rIntX = Math.ceil(rxPx); const rIntY = Math.ceil(ryPx);
    const xLo = Math.max(rIntX + 4, prof.bodyBbox.x + Math.round(prof.bodyBbox.w * 0.08));
    const xHi = Math.min(cols - rIntX - 4, prof.bodyBbox.x + Math.round(prof.bodyBbox.w * 0.92));

    for (let cy = postStartY; cy <= postEndY; cy += 5) {
      for (let cx = xLo; cx <= xHi; cx += 5) {
        // Stay away from spinal column / descending aorta at central midline (+- 12% of body width)
        if (Math.abs(cx - midX) < prof.bodyBbox.w * 0.13) continue;
        const centerHu = f[cy * cols + cx] * sl + ic;
        if (centerHu < -18 || centerHu > 60) continue;

        // Check that there is aerated lung (<-400 HU) directly anterior to (cx, cy) on this slice — confirms intrathoracic pleural space, NOT paraspinal muscle / spleen / liver!
        let lungAhead = 0;
        for (let ay = cy - rIntY - 2; ay >= Math.max(prof.bodyBbox.y, cy - Math.round(prof.bodyBbox.h * 0.45)); ay -= 3) {
          const hu = f[ay * cols + cx] * sl + ic;
          if (hu < -400 && hu > -960) lungAhead += 1;
          if (lungAhead >= 4) break;
        }
        if (lungAhead < 4) continue;

        // Check posterior rib/chest wall boundary exists behind it (not outside body)
        let wallBehind = 0;
        for (let py = cy + rIntY; py <= Math.min(rows - 1, cy + Math.round(prof.bodyBbox.h * 0.25)); py += 3) {
          const hu = f[py * cols + cx] * sl + ic;
          if (hu > 120 || (hu > -120 && hu < -30)) { wallBehind += 1; break; }
        }
        if (!wallBehind) continue;

        // Sample exact 1.0 cm2 circular ROI
        const vals = [];
        let outOfFluid = 0;
        for (let y = cy - rIntY; y <= cy + rIntY; y += 1) {
          const dy = (y - cy) / ryPx;
          const rOff = y * cols;
          for (let x = cx - rIntX; x <= cx + rIntX; x += 1) {
            const dx = (x - cx) / rxPx;
            if (dx * dx + dy * dy > 1) continue;
            const hu = f[rOff + x] * sl + ic;
            vals.push(hu);
            if (hu < -25 || hu > 75) outOfFluid += 1;
          }
        }
        if (!vals.length || outOfFluid / vals.length > 0.08) continue;

        vals.sort((a, b) => a - b);
        const n = vals.length;
        const mean = vals.reduce((a, b) => a + b, 0) / n;
        const sd = Math.sqrt(Math.max(0, vals.reduce((a, b) => a + (b - mean) ** 2, 0) / n));
        const med = vals[Math.floor(n / 2)];
        // Effusion fluid is relatively homogeneous (low SD, typically < 28 HU) and fluid-attenuation (-10 to 45 HU typical, up to 60 for hemothorax)
        if (sd > 32 || mean < -15 || mean > 60) continue;

        // Score by how large & homogeneous the surrounding fluid pocket is (measure fluid extent along 8 rays)
        let minRayMm = 999; let avgRayMm = 0;
        const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [0.7, 0.7], [-0.7, 0.7], [0.7, -0.7], [-0.7, -0.7]];
        for (const [ux, uy] of dirs) {
          let dist = 0;
          for (let step = 1; step <= 45; step += 1) {
            const tx = Math.round(cx + ux * step);
            const ty = Math.round(cy + uy * step);
            if (tx < 0 || ty < 0 || tx >= cols || ty >= rows) break;
            const hu = f[ty * cols + tx] * sl + ic;
            if (hu < -30 || hu > 75) break;
            dist = step;
          }
          const dMm = dist * ((cs + rs) / 2);
          if (dMm < minRayMm) minRayMm = dMm;
          avgRayMm += dMm / dirs.length;
        }
        if (minRayMm < radMm * 0.85) continue; // ROI must fit comfortably inside the fluid pocket!

        const pocketScore = (minRayMm * 2 + avgRayMm) / (1 + sd * 0.05);
        const side = patientSideOfColumn(cx, midX, vol.iop);
        if (!bestBySide[side] || pocketScore > bestBySide[side].pocketScore) {
          const p25 = vals[Math.floor(n * 0.25)];
          const p75 = vals[Math.floor(n * 0.75)];
          bestBySide[side] = {
            side,
            pocketScore,
            frame_index: s.frameIndex,
            viewer_image_number: s.viewerImageNumber,
            slice_position_mm: s.slicePositionMm,
            center_px: [cx, cy],
            radius_px: [r1(rxPx), r1(ryPx)],
            area_mm2: r2(Math.PI * rxPx * cs * ryPx * rs),
            area_cm2: r2((Math.PI * rxPx * cs * ryPx * rs) / 100),
            pixel_count: n,
            mean_hu: r1(mean),
            median_hu: r1(med),
            sd_hu: r1(sd),
            iqr_hu: r1(p75 - p25),
            min_hu: r1(vals[0]),
            max_hu: r1(vals[n - 1]),
            estimated_pocket_min_radius_mm: r1(minRayMm),
            estimated_pocket_avg_radius_mm: r1(avgRayMm),
          };
        }
      }
    }
  }

  for (const side of ['left', 'right']) {
    if (bestBySide[side]) delete bestBySide[side].pocketScore;
  }
  return bestBySide;
}

function renderAxialPack(vol, study, indices, win, title, { cropRect = null, tilePx = 240, drawEffusions = [] } = {}) {
  const colsGrid = Math.ceil(Math.sqrt(indices.length));
  const rowsGrid = Math.ceil(indices.length / colsGrid);
  const hdrH = 18;
  const pad = 4;
  const topBanner = 22;
  const lat = edgeLaterality(vol.iop);
  const canvas = new Canvas2D(colsGrid * (tilePx + pad) + pad, topBanner + rowsGrid * (tilePx + hdrH + pad) + pad, [10, 14, 22, 255]);
  canvas.fillRect(0, 0, canvas.width, topBanner, [20, 28, 42, 255]);
  canvas.drawText(6, 7, `${study.patient?.mrn || study.id} | ${title} | ${lat.imageLeft}-IMG-${lat.imageRight}`, [220, 235, 255, 255], { bg: null });

  const sr = cropRect || { x: 0, y: 0, w: vol.columns, h: vol.rows };
  const tiles = [];
  for (let i = 0; i < indices.length; i += 1) {
    const zi = indices[i];
    const s = vol.slices[zi];
    const rgba = frameToRgba(s.frame, s.meta, win);
    const gx = i % colsGrid; const gy = Math.floor(i / colsGrid);
    const x0 = pad + gx * (tilePx + pad);
    const y0 = topBanner + pad + gy * (tilePx + hdrH + pad);
    canvas.fillRect(x0, y0, tilePx, hdrH, [24, 34, 48, 255]);
    const loc = s.slicePositionMm != null ? `${s.slicePositionMm.toFixed(1)}MM` : '?';
    canvas.drawText(x0 + 4, y0 + 5, `F:${s.frameIndex} IM:${s.viewerImageNumber} LOC:${loc}`, [255, 230, 120, 255], { bg: null });
    canvas.blitRgba(rgba, vol.columns, vol.rows, x0, y0 + hdrH, tilePx, tilePx, { srcRect: sr });
    canvas.drawText(x0 + 3, y0 + hdrH + 3, lat.imageLeft, [120, 230, 255, 255], { bg: [0, 0, 0, 150], pad: 1 });
    canvas.drawText(x0 + tilePx - 11, y0 + hdrH + 3, lat.imageRight, [120, 230, 255, 255], { bg: [0, 0, 0, 150], pad: 1 });

    for (const ef of drawEffusions) {
      if (ef.frame_index !== s.frameIndex) continue;
      const cx = x0 + ((ef.center_px[0] - sr.x) / sr.w) * tilePx;
      const cy = y0 + hdrH + ((ef.center_px[1] - sr.y) / sr.h) * tilePx;
      const rx = (ef.radius_px[0] / sr.w) * tilePx;
      canvas.drawCircle(cx, cy, Math.max(3, rx), [80, 255, 130, 255], 2);
      canvas.drawText(Math.max(x0 + 2, cx - 32), Math.max(y0 + hdrH + 2, cy - rx - 13), `${ef.side.toUpperCase()} ${ef.mean_hu}HU ${ef.area_cm2}CM2`, [80, 255, 130, 255], { bg: [0, 0, 0, 210], pad: 1 });
    }
    tiles.push({ tile: i + 1, frame_index: s.frameIndex, viewer_image_number: s.viewerImageNumber, slice_position_mm: s.slicePositionMm });
  }
  return { png: canvas.toPng(), tiles };
}

function sampleRange(lo, hi, count) {
  const out = [];
  const span = Math.max(0, hi - lo);
  const n = Math.min(count, span + 1);
  for (let k = 0; k < n; k += 1) {
    out.push(n === 1 ? Math.round((lo + hi) / 2) : Math.round(lo + (k * span) / (n - 1)));
  }
  return out;
}

const _rawTools = [
  {
    name: 'imaging_ctpa_screen',
    description:
      'Targeted quantitative + multi-window screening pack for CT pulmonary angiograms (CTPA) and contrast chest CTs. Automatically landmarks the PA tree, cardiac 4-chamber level, lung bases, and upper abdomen; checks PA contrast bolus adequacy (HU); automatically detects dependent pleural effusions and measures a calibrated ~1.0 cm2 circular ROI HU (mean/median/SD/IQR) on each side; and renders targeted screening montages for pack="pa_tree" | "cardiac_rv_lv" | "effusion" | "lung_survey" | "mediastinum_abdomen" | "bone_survey".',
    inputSchema: {
      type: 'object',
      properties: {
        study_id: { type: 'string', description: 'ImagingStudy ID (provide study_id, mrn, or accession).' },
        mrn: { type: 'string', description: 'Patient MRN.' },
        accession: { type: 'string', description: 'Study accession.' },
        series_uid: { type: 'string', description: 'Optional SeriesInstanceUID.' },
        pack: {
          type: 'string',
          enum: ['pa_tree', 'cardiac_rv_lv', 'effusion', 'lung_survey', 'mediastinum_abdomen', 'bone_survey'],
          description: 'Which targeted visual screening pack to render. Default: pa_tree.',
        },
        count: { type: 'integer', description: 'Number of montage tiles (4-25, default 16 for surveys/pa_tree, 9 for cardiac_rv_lv).' },
        detect_effusions: { type: 'boolean', description: 'Run automated dependent pleural effusion detector & calibrated 1 cm2 ROI HU sampler. Default: true.' },
      },
    },
    run: async (args, h) => {
      const study = await resolveStudy(h, { study_id: args.study_id, mrn: args.mrn, accession: args.accession, modality: args.study_id || args.accession ? undefined : 'CT' });
      const vol = await loadSeriesVolume(h, study, args.series_uid || null);
      const prof = profileThorax(vol);
      const effusions = args.detect_effusions !== false ? detectPleuralEffusions(vol, prof) : null;

      const pack = args.pack || 'pa_tree';
      const defaultCount = pack === 'cardiac_rv_lv' ? 9 : 16;
      const count = Math.min(Math.max(Number(args.count) || defaultCount, 1), 25);

      // Tight body crop (adds 10% margin around thorax so vessels/organs fill each tile!)
      const b = prof.bodyBbox;
      const sideFull = Math.min(Math.max(vol.columns, vol.rows), Math.round(Math.max(b.w, b.h) * 1.12));
      const bCx = b.x + b.w / 2; const bCy = b.y + b.h / 2;
      const bodyCrop = {
        x: Math.max(0, Math.min(vol.columns - sideFull, Math.round(bCx - sideFull / 2))),
        y: Math.max(0, Math.min(vol.rows - sideFull, Math.round(bCy - sideFull / 2))),
        w: Math.min(sideFull, vol.columns),
        h: Math.min(sideFull, vol.rows),
      };
      // Central mediastinal/PA zoom crop (~65% of body width) for crisp pulmonary artery PE visualization!
      const paSide = Math.round(bodyCrop.w * 0.68);
      const paCrop = {
        x: Math.max(0, Math.min(vol.columns - paSide, Math.round(bCx - paSide / 2))),
        y: Math.max(0, Math.min(vol.rows - paSide, Math.round(bCy - paSide / 2))),
        w: Math.min(paSide, vol.columns),
        h: Math.min(paSide, vol.rows),
      };

      const pngs = [];
      let renderedPack = null;

      if (pack === 'pa_tree') {
        const idx = sampleRange(prof.paRange[0], prof.paRange[1], count);
        const r = renderAxialPack(vol, study, idx, WINDOWS.ctpa, 'PA TREE CTPA (W700 L100)', { cropRect: paCrop, tilePx: count <= 9 ? 320 : 256 });
        pngs.push(r.png);
        renderedPack = { pack, window: WINDOWS.ctpa, tiles: r.tiles };
      } else if (pack === 'cardiac_rv_lv') {
        const idx = sampleRange(prof.cardiacRange[0], prof.cardiacRange[1], count);
        const r = renderAxialPack(vol, study, idx, WINDOWS.ctpa, 'CARDIAC 4-CHAMBER RV/LV (W700 L100)', { cropRect: paCrop, tilePx: 300 });
        pngs.push(r.png);
        renderedPack = { pack, window: WINDOWS.ctpa, tiles: r.tiles };
      } else if (pack === 'effusion') {
        const found = [effusions?.left, effusions?.right].filter(Boolean);
        const idx = found.length
          ? [...new Set(found.map((e) => e.frame_index))]
          : sampleRange(prof.lungLo, Math.round(prof.lungLo + prof.lungSpan * 0.5), 4);
        const r = renderAxialPack(vol, study, idx, WINDOWS.mediastinum, 'PLEURAL EFFUSION 1CM2 ROI (W350 L40)', { cropRect: bodyCrop, tilePx: idx.length <= 2 ? 480 : 320, drawEffusions: found });
        pngs.push(r.png);
        renderedPack = { pack, window: WINDOWS.mediastinum, tiles: r.tiles };
      } else if (pack === 'lung_survey') {
        const idx = sampleRange(prof.lungLo, prof.lungHi, count);
        const r = renderAxialPack(vol, study, idx, WINDOWS.lung, 'LUNG PARENCHYMA SURVEY (W1500 L-600)', { cropRect: bodyCrop, tilePx: 240 });
        pngs.push(r.png);
        renderedPack = { pack, window: WINDOWS.lung, tiles: r.tiles };
      } else if (pack === 'mediastinum_abdomen') {
        const idx = sampleRange(0, vol.slices.length - 1, count);
        const r = renderAxialPack(vol, study, idx, WINDOWS.soft_tissue, 'MEDIASTINUM & UPPER ABDOMEN (W400 L40)', { cropRect: bodyCrop, tilePx: 240 });
        pngs.push(r.png);
        renderedPack = { pack, window: WINDOWS.soft_tissue, tiles: r.tiles };
      } else if (pack === 'bone_survey') {
        const idx = sampleRange(0, vol.slices.length - 1, count);
        const r = renderAxialPack(vol, study, idx, WINDOWS.bone, 'OSSEOUS BONE SURVEY (W1500 L300)', { cropRect: bodyCrop, tilePx: 240 });
        pngs.push(r.png);
        renderedPack = { pack, window: WINDOWS.bone, tiles: r.tiles };
      }

      const bolusStatus = prof.peakContrastHu == null ? 'not_measurable'
        : prof.peakContrastHu >= 250 ? 'adequate_for_ctpa'
        : prof.peakContrastHu >= 180 ? 'borderline_opacification'
        : 'suboptimal_or_noncontrast';

      return mcpResult({
        branch: h.branch,
        study_id: study.id,
        provenance: `ImagingStudy/${study.id}`,
        patient_mrn: study.patient?.mrn || null,
        accession: study.accession || null,
        slice_count: vol.slices.length,
        pixel_spacing_mm: { row: vol.rowSpacing, column: vol.columnSpacing },
        z_spacing_mm: r2(vol.zSpacing),
        landmarks: {
          lung_base_frame: prof.lungLo,
          lung_base_loc_mm: vol.slices[prof.lungLo]?.slicePositionMm ?? null,
          lung_apex_frame: prof.lungHi,
          lung_apex_loc_mm: vol.slices[prof.lungHi]?.slicePositionMm ?? null,
          pa_tree_frame_range: prof.paRange,
          cardiac_4chamber_frame_range: prof.cardiacRange,
          upper_abdomen_frame_range: prof.abdomenRange,
        },
        contrast_bolus: {
          peak_central_vascular_p90_hu: prof.peakContrastHu,
          peak_frame_index: prof.peakContrastZi,
          adequacy: bolusStatus,
        },
        pleural_effusion_screen: effusions ? {
          left: effusions.left || { detected: false, note: 'No homogeneous >=1 cm2 posterior fluid pocket detected automatically; visually verify on mediastinal window.' },
          right: effusions.right || { detected: false, note: 'No homogeneous >=1 cm2 posterior fluid pocket detected automatically; visually verify on mediastinal window.' },
        } : null,
        rendered_pack: renderedPack,
        clinical_safety_note:
          'Screening montages assist rapid review; verify suspected PE filling defects, RV/LV ratio, effusion ROI placement, and extrapulmonary lesions on targeted slices with imaging_ct_slice_inspect or tighter z-ranges in imaging_ct_volume_index.',
      }, pngs);
    },
  },
];


const _KEEP_MAP = {"imaging_ctpa_screen": "imaging_ctpa_screen"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
