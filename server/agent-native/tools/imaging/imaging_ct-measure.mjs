// Calibrated CT Slice Multi-Window Inspector, Hounsfield Unit (HU) ROI Analyzer,
// and Calibrated In-Plane Distance / Ratio Measurer.
// Directly fixes the viewer3d.js Rectangle ROI bug (mean: null, sd: null) and MPR tool absence.
import {
  resolveStudy, loadSeriesVolume, resolveSlice, resolveWindow,
  frameToRgba, edgeLaterality, patientSideOfColumn, Canvas2D, mcpResult,
} from './_core.mjs';

function pointInPoly(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i, i += 1) {
    const [xi, yi] = pts[i]; const [xj, yj] = pts[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function r2(v) { return v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100; }

function computeRoiStats(slice, roiSpec) {
  const { meta, frame } = slice;
  const cols = meta.columns; const rows = meta.rows;
  const rs = meta.rowSpacing; const cs = meta.columnSpacing;
  const slope = meta.slope ?? 1; const intercept = meta.intercept ?? 0;
  const shape = String(roiSpec.shape || 'circle').toLowerCase();

  const vals = [];
  let drawSpec = null;
  let areaMm2 = null;

  if (shape === 'circle' || shape === 'ellipse') {
    const cx = Number(roiSpec.cx ?? roiSpec.x);
    const cy = Number(roiSpec.cy ?? roiSpec.y);
    let rxPx; let ryPx;
    if (shape === 'circle') {
      if (Number(roiSpec.area_cm2) > 0 && rs > 0 && cs > 0) {
        const radMm = Math.sqrt((Number(roiSpec.area_cm2) * 100) / Math.PI);
        rxPx = radMm / cs;
        ryPx = radMm / rs;
      } else if (Number(roiSpec.radius_mm) > 0 && rs > 0 && cs > 0) {
        rxPx = Number(roiSpec.radius_mm) / cs;
        ryPx = Number(roiSpec.radius_mm) / rs;
      } else {
        rxPx = Number(roiSpec.radius_px ?? roiSpec.r ?? 8);
        ryPx = rxPx;
      }
    } else {
      rxPx = Number(roiSpec.rx ?? roiSpec.radius_x ?? 10);
      ryPx = Number(roiSpec.ry ?? roiSpec.radius_y ?? 10);
    }
    if (!Number.isFinite(cx) || !Number.isFinite(cy) || !(rxPx > 0) || !(ryPx > 0)) {
      throw new Error(`Invalid ${shape} ROI parameters: ${JSON.stringify(roiSpec)}`);
    }
    const x0 = Math.max(0, Math.floor(cx - rxPx)); const x1 = Math.min(cols - 1, Math.ceil(cx + rxPx));
    const y0 = Math.max(0, Math.floor(cy - ryPx)); const y1 = Math.min(rows - 1, Math.ceil(cy + ryPx));
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const dx = (x - cx) / rxPx; const dy = (y - cy) / ryPx;
        if (dx * dx + dy * dy <= 1) vals.push(frame[y * cols + x] * slope + intercept);
      }
    }
    areaMm2 = rs > 0 && cs > 0 ? Math.PI * rxPx * cs * ryPx * rs : null;
    drawSpec = { kind: 'ellipse', cx, cy, rx: rxPx, ry: ryPx };
  } else if (shape === 'rect') {
    const x0 = Math.round(Number(roiSpec.x0 ?? roiSpec.x));
    const y0 = Math.round(Number(roiSpec.y0 ?? roiSpec.y));
    const x1 = Math.round(roiSpec.x1 != null ? Number(roiSpec.x1) : x0 + Number(roiSpec.width || 0));
    const y1 = Math.round(roiSpec.y1 != null ? Number(roiSpec.y1) : y0 + Number(roiSpec.height || 0));
    const minX = Math.max(0, Math.min(x0, x1)); const maxX = Math.min(cols - 1, Math.max(x0, x1));
    const minY = Math.max(0, Math.min(y0, y1)); const maxY = Math.min(rows - 1, Math.max(y0, y1));
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) vals.push(frame[y * cols + x] * slope + intercept);
    }
    areaMm2 = rs > 0 && cs > 0 ? (maxX - minX + 1) * cs * (maxY - minY + 1) * rs : null;
    drawSpec = { kind: 'rect', x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
  } else if (shape === 'polygon') {
    const pts = (roiSpec.points || []).map((p) => [Number(p[0]), Number(p[1])]);
    if (pts.length < 3) throw new Error('Polygon ROI requires at least 3 points.');
    const xs = pts.map((p) => p[0]); const ys = pts.map((p) => p[1]);
    const minX = Math.max(0, Math.floor(Math.min(...xs))); const maxX = Math.min(cols - 1, Math.ceil(Math.max(...xs)));
    const minY = Math.max(0, Math.floor(Math.min(...ys))); const maxY = Math.min(rows - 1, Math.ceil(Math.max(...ys)));
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        if (pointInPoly(x, y, pts)) vals.push(frame[y * cols + x] * slope + intercept);
      }
    }
    areaMm2 = rs > 0 && cs > 0 ? vals.length * rs * cs : null;
    drawSpec = { kind: 'polygon', pts };
  } else {
    throw new Error(`Unsupported ROI shape "${shape}". Use circle, rect, ellipse, or polygon.`);
  }

  if (!vals.length) {
    return { label: roiSpec.label || null, shape, pixel_count: 0, mean_hu: null, median_hu: null, sd_hu: null, drawSpec };
  }
  vals.sort((a, b) => a - b);
  const n = vals.length;
  let sum = 0; let sumSq = 0;
  let cAir = 0; let cFat = 0; let cSimple = 0; let cComplex = 0; let cBlood = 0; let cSoft = 0;
  for (let i = 0; i < n; i += 1) {
    const v = vals[i];
    sum += v; sumSq += v * v;
    if (v < -200) cAir += 1;
    else if (v < -30) cFat += 1;
    else if (v <= 20) cSimple += 1;
    else if (v <= 50) cComplex += 1;
    else if (v <= 90) cBlood += 1;
    else cSoft += 1;
  }
  const mean = sum / n;
  const sd = Math.sqrt(Math.max(0, sumSq / n - mean * mean));
  const q = (p) => vals[Math.min(n - 1, Math.max(0, Math.floor(p * (n - 1))))];
  const p25 = q(0.25); const p75 = q(0.75);
  const cxDraw = drawSpec.kind === 'ellipse' ? drawSpec.cx : drawSpec.kind === 'rect' ? drawSpec.x + drawSpec.w / 2 : drawSpec.pts[0][0];

  return {
    label: roiSpec.label || null,
    shape,
    anatomic_side: patientSideOfColumn(cxDraw, cols / 2, meta.iop),
    pixel_count: n,
    area_mm2: r2(areaMm2),
    area_cm2: areaMm2 != null ? r2(areaMm2 / 100) : null,
    mean_hu: r2(mean),
    median_hu: r2(q(0.5)),
    sd_hu: r2(sd),
    iqr_hu: r2(p75 - p25),
    min_hu: r2(vals[0]),
    max_hu: r2(vals[n - 1]),
    p10_hu: r2(q(0.1)),
    p90_hu: r2(q(0.9)),
    composition_pct: {
      air_lt_m200: r2((cAir / n) * 100),
      fat_m200_to_m30: r2((cFat / n) * 100),
      simple_fluid_m30_to_20: r2((cSimple / n) * 100),
      exudate_or_complex_20_to_50: r2((cComplex / n) * 100),
      hemorrhage_50_to_90: r2((cBlood / n) * 100),
      soft_tissue_or_contrast_gt_90: r2((cSoft / n) * 100),
    },
    drawSpec,
  };
}

const _rawTools = [
  {
    name: 'imaging_ct_slice_inspect',
    description:
      'Inspect a specific CT/MR slice (resolved by frame_index, viewer_image_number, or slice_position_mm) at full resolution across one or more windows (e.g., ["mediastinum", "lung"]), optionally zoomed to a crop, compute exact calibrated HU ROI statistics (circle with optional area_cm2 auto-sizing, rect, ellipse, polygon) and calibrated in-plane mm lengths/ratios, and return a visual verification PNG with overlays and R/L markers.',
    inputSchema: {
      type: 'object',
      properties: {
        study_id: { type: 'string', description: 'ImagingStudy ID (provide study_id, mrn, or accession).' },
        mrn: { type: 'string', description: 'Patient MRN.' },
        accession: { type: 'string', description: 'Study accession.' },
        series_uid: { type: 'string', description: 'Optional SeriesInstanceUID.' },
        frame_index: { type: 'integer', description: '0-based sorted frame index.' },
        viewer_image_number: { type: 'integer', description: '1-based viewer image number (frame_index + 1).' },
        slice_position_mm: { type: 'number', description: 'Slice position in mm (matches viewer Loc mm; snaps to nearest slice).' },
        windows: {
          type: 'array',
          description: 'List of 1-4 windows to display side-by-side (strings like "mediastinum", "lung", "ctpa", "bone", "soft_tissue", or {center, width}). Default: ["mediastinum", "lung"].',
          items: {},
        },
        crop: {
          type: 'object',
          description: 'Optional zoom crop centered at pixel (x, y) with radius_px (or width_mm).',
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
            radius_px: { type: 'number' },
            width_mm: { type: 'number' },
          },
        },
        rois: {
          type: 'array',
          description: 'Optional calibrated HU ROIs to measure and draw on this slice. Circle supports {shape:"circle", x, y, area_cm2:1.0} or radius_mm/radius_px; rect supports {shape:"rect", x, y, width, height} or x0/y0/x1/y1.',
          items: { type: 'object' },
        },
        lines: {
          type: 'array',
          description: 'Optional calibrated mm line measurements [{label, p1:[x,y], p2:[x,y]}]. If 2 lines given, ratio line1/line2 is also computed (e.g. RV/LV ratio).',
          items: { type: 'object' },
        },
        grid: { type: 'boolean', description: 'Overlay pixel coordinate grid ticks on rendered slice(s). Default: false.' },
        panel_size: { type: 'integer', description: 'Pixel size per rendered window panel (256-768, default 512).' },
      },
    },
    run: async (args, h) => {
      const study = await resolveStudy(h, { study_id: args.study_id, mrn: args.mrn, accession: args.accession, modality: args.study_id || args.accession ? undefined : 'CT' });
      const vol = await loadSeriesVolume(h, study, args.series_uid || null);
      const { slice, deltaMm } = resolveSlice(vol, {
        frame_index: args.frame_index,
        viewer_image_number: args.viewer_image_number,
        slice_position_mm: args.slice_position_mm,
      });
      const { meta, frame } = slice;
      const lat = edgeLaterality(meta.iop);

      // Compute ROI statistics
      const roiResults = [];
      const drawRois = [];
      for (const rSpec of (args.rois || [])) {
        const res = computeRoiStats(slice, rSpec);
        drawRois.push({ ...res.drawSpec, label: res.label, mean_hu: res.mean_hu, area_cm2: res.area_cm2 });
        const { drawSpec: _d, ...clean } = res;
        roiResults.push(clean);
      }

      // Compute calibrated line distances
      const lineResults = [];
      for (const ln of (args.lines || [])) {
        const p1 = ln.p1; const p2 = ln.p2;
        if (!Array.isArray(p1) || !Array.isArray(p2)) continue;
        const dxPx = Number(p2[0]) - Number(p1[0]);
        const dyPx = Number(p2[1]) - Number(p1[1]);
        const lengthMm = meta.columnSpacing > 0 && meta.rowSpacing > 0
          ? Math.hypot(dxPx * meta.columnSpacing, dyPx * meta.rowSpacing)
          : null;
        lineResults.push({
          label: ln.label || null,
          p1: [Number(p1[0]), Number(p1[1])],
          p2: [Number(p2[0]), Number(p2[1])],
          length_px: r2(Math.hypot(dxPx, dyPx)),
          length_mm: r2(lengthMm),
        });
      }
      const lineRatio = lineResults.length === 2 && lineResults[0].length_mm && lineResults[1].length_mm
        ? {
          numerator: lineResults[0].label || 'line_1',
          denominator: lineResults[1].label || 'line_2',
          ratio: r2(lineResults[0].length_mm / lineResults[1].length_mm),
        }
        : null;

      // Determine crop rectangle in source pixels
      let srcRect = { x: 0, y: 0, w: meta.columns, h: meta.rows };
      if (args.crop && Number.isFinite(Number(args.crop.x)) && Number.isFinite(Number(args.crop.y))) {
        const cx = Number(args.crop.x); const cy = Number(args.crop.y);
        let rad = Number(args.crop.radius_px) || 0;
        if (!rad && Number(args.crop.width_mm) > 0 && meta.columnSpacing > 0) {
          rad = (Number(args.crop.width_mm) / 2) / meta.columnSpacing;
        }
        if (!(rad > 0)) rad = 64;
        const side = Math.min(Math.max(16, Math.round(rad * 2)), Math.min(meta.columns, meta.rows));
        const x0 = Math.max(0, Math.min(meta.columns - side, Math.round(cx - side / 2)));
        const y0 = Math.max(0, Math.min(meta.rows - side, Math.round(cy - side / 2)));
        srcRect = { x: x0, y: y0, w: side, h: side };
      }

      // Render multi-window panel PNG
      const winList = (Array.isArray(args.windows) && args.windows.length ? args.windows : ['mediastinum', 'lung']).slice(0, 4).map((w) => resolveWindow(w));
      const panelPx = Math.min(Math.max(Number(args.panel_size) || (winList.length === 1 ? 560 : 460), 256), 768);
      const hdrH = 26;
      const pad = 6;
      const canvas = new Canvas2D(winList.length * (panelPx + pad) + pad, hdrH + panelPx + pad * 2, [10, 14, 22, 255]);

      const toPanel = (px, py, x0, y0) => [
        x0 + ((px - srcRect.x) / srcRect.w) * panelPx,
        y0 + ((py - srcRect.y) / srcRect.h) * panelPx,
      ];

      for (let wi = 0; wi < winList.length; wi += 1) {
        const win = winList[wi];
        const rgba = frameToRgba(frame, meta, win);
        const x0 = pad + wi * (panelPx + pad);
        const y0 = pad + hdrH;
        canvas.fillRect(x0, pad, panelPx, hdrH - 2, [22, 30, 44, 255]);
        const locStr = slice.slicePositionMm != null ? `${slice.slicePositionMm.toFixed(1)}MM` : 'N/A';
        canvas.drawText(x0 + 6, pad + 7, `${win ? win.name : 'AUTO'} | F:${slice.frameIndex} IM:${slice.viewerImageNumber} LOC:${locStr}`, [255, 230, 130, 255], { bg: null });

        canvas.blitRgba(rgba, meta.columns, meta.rows, x0, y0, panelPx, panelPx, { srcRect });
        canvas.drawText(x0 + 5, y0 + 5, lat.imageLeft, [120, 230, 255, 255], { bg: [0, 0, 0, 170], pad: 2 });
        canvas.drawText(x0 + panelPx - 14, y0 + 5, lat.imageRight, [120, 230, 255, 255], { bg: [0, 0, 0, 170], pad: 2 });

        // Scale bar (20 mm or 10 mm if zoomed)
        if (meta.columnSpacing > 0) {
          const barMm = srcRect.w * meta.columnSpacing < 90 ? 10 : 50;
          const barPx = (barMm / meta.columnSpacing) * (panelPx / srcRect.w);
          if (barPx > 12 && barPx < panelPx * 0.5) {
            const bx = x0 + 10; const by = y0 + panelPx - 14;
            canvas.drawLine(bx, by, bx + barPx, by, [100, 240, 255, 255], 2);
            canvas.drawText(bx, by - 12, `${barMm}MM`, [140, 245, 255, 255], { bg: [0, 0, 0, 170], pad: 1 });
          }
        }

        if (args.grid) {
          const stepPx = srcRect.w <= 128 ? 16 : 64;
          for (let gx = Math.ceil(srcRect.x / stepPx) * stepPx; gx < srcRect.x + srcRect.w; gx += stepPx) {
            const [px] = toPanel(gx, srcRect.y, x0, y0);
            for (let y = y0; y < y0 + panelPx; y += 3) canvas.setPixel(px, y, [0, 220, 255, 80]);
            canvas.drawText(px - 8, y0 + 18, String(gx), [160, 240, 255, 255], { bg: [0, 0, 0, 160], pad: 1 });
          }
          for (let gy = Math.ceil(srcRect.y / stepPx) * stepPx; gy < srcRect.y + srcRect.h; gy += stepPx) {
            const [, py] = toPanel(srcRect.x, gy, x0, y0);
            for (let x = x0; x < x0 + panelPx; x += 3) canvas.setPixel(x, py, [0, 220, 255, 80]);
            canvas.drawText(x0 + 4, py - 4, String(gy), [160, 240, 255, 255], { bg: [0, 0, 0, 160], pad: 1 });
          }
        }

        // Draw ROIs
        for (const dr of drawRois) {
          const col = [80, 255, 130, 255];
          if (dr.kind === 'ellipse') {
            const [cx, cy] = toPanel(dr.cx, dr.cy, x0, y0);
            const rx = (dr.rx / srcRect.w) * panelPx;
            const ry = (dr.ry / srcRect.h) * panelPx;
            const steps = 40;
            let px = cx + rx; let py = cy;
            for (let k = 1; k <= steps; k += 1) {
              const a = (2 * Math.PI * k) / steps;
              const nx = cx + Math.cos(a) * rx; const ny = cy + Math.sin(a) * ry;
              canvas.drawLine(px, py, nx, ny, col, 2);
              px = nx; py = ny;
            }
            const lbl = `${dr.label ? `${dr.label} ` : ''}${dr.mean_hu != null ? `${dr.mean_hu}HU` : ''}${dr.area_cm2 ? ` ${dr.area_cm2}CM2` : ''}`;
            canvas.drawText(Math.max(x0 + 2, cx - 30), Math.max(y0 + 2, cy - ry - 14), lbl, col, { bg: [0, 0, 0, 200], pad: 2 });
          } else if (dr.kind === 'rect') {
            const [rx0, ry0] = toPanel(dr.x, dr.y, x0, y0);
            const rw = (dr.w / srcRect.w) * panelPx; const rh = (dr.h / srcRect.h) * panelPx;
            canvas.drawRect(rx0, ry0, rw, rh, col, 2);
            canvas.drawText(rx0, Math.max(y0 + 2, ry0 - 12), `${dr.mean_hu ?? '?'}HU`, col, { bg: [0, 0, 0, 200], pad: 2 });
          } else if (dr.kind === 'polygon') {
            const pts = dr.pts.map(([px, py]) => toPanel(px, py, x0, y0));
            canvas.drawPolygon(pts, col, 2);
          }
        }

        // Draw Lines
        for (const ln of lineResults) {
          const [ax, ay] = toPanel(ln.p1[0], ln.p1[1], x0, y0);
          const [bx, by] = toPanel(ln.p2[0], ln.p2[1], x0, y0);
          canvas.drawLine(ax, ay, bx, by, [255, 220, 60, 255], 2);
          canvas.drawCrosshair(ax, ay, 4, 1, [255, 220, 60, 255]);
          canvas.drawCrosshair(bx, by, 4, 1, [255, 220, 60, 255]);
          const lbl = `${ln.label ? `${ln.label} ` : ''}${ln.length_mm != null ? `${ln.length_mm}MM` : `${ln.length_px}PX`}`;
          canvas.drawText((ax + bx) / 2, (ay + by) / 2 - 10, lbl, [255, 230, 90, 255], { bg: [0, 0, 0, 200], pad: 2 });
        }
      }

      return mcpResult({
        branch: h.branch,
        study_id: study.id,
        provenance: `ImagingStudy/${study.id}`,
        patient_mrn: study.patient?.mrn || null,
        series_uid: vol.seriesUid,
        sop_uid: slice.sopUid,
        frame_index: slice.frameIndex,
        viewer_image_number: slice.viewerImageNumber,
        slice_position_mm: slice.slicePositionMm,
        requested_z_delta_mm: deltaMm,
        dimensions_px: { rows: meta.rows, columns: meta.columns },
        pixel_spacing_mm: meta.rowSpacing && meta.columnSpacing ? { row: meta.rowSpacing, column: meta.columnSpacing } : null,
        crop_px: srcRect,
        orientation: {
          image_left_is_patient: lat.imageLeft === 'R' ? 'right' : 'left',
          image_right_is_patient: lat.imageRight === 'L' ? 'left' : 'right',
        },
        rois: roiResults,
        lines: lineResults,
        ...(lineRatio ? { line_ratio: lineRatio } : {}),
      }, [canvas.toPng()]);
    },
  },
];


const _KEEP_MAP = {"imaging_ct_slice_inspect": "imaging_ct_slice_inspect"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
