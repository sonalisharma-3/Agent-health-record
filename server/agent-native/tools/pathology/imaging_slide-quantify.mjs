// Calibrated Whole-Slide Image (WSI) Quantitative Tissue Fragment Analyzer & Annotator.
// Fetches tiles via platform HTTP /pathology/slides/:id/tiles/... on the caller's branch,
// segments tissue fragments >= min_area_mm2, computes calibrated mm2 & um2 areas,
// orders fragments spatially (top/middle/bottom), renders a color-coded labeled PNG,
// and optionally persists calibrated level-0 polygon annotations visible in the Pathology viewer.
import {
  assertWritableBranch, fetchBinary, decodeJpegBatchRgb, Canvas2D, mcpResult,
} from './_core.mjs';
import {
  otsu, dilate, erode, components, traceBoundary, simplify, polygonArea, polygonPerimeter,
} from '../../../lib/slide-analysis.mjs';

const r2 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);
const r3 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000);

const PALETTE = [
  { hex: '#00c853', rgba: [0, 200, 83, 255] },
  { hex: '#2979ff', rgba: [41, 121, 255, 255] },
  { hex: '#ff6d00', rgba: [255, 109, 0, 255] },
  { hex: '#d500f9', rgba: [213, 0, 249, 255] },
  { hex: '#00b8d4', rgba: [0, 184, 212, 255] },
  { hex: '#ff1744', rgba: [255, 23, 68, 255] },
];

const OD = new Float32Array(256);
for (let i = 0; i < 256; i += 1) OD[i] = -Math.log10((i + 1) / 256);

async function resolveSlideId(h, { slide_id, mrn }) {
  if (slide_id) return slide_id;
  if (!mrn) throw new Error('Provide either slide_id or mrn.');
  const wl = await h.api('/api/pathology/worklist?queue=all&all=1', { role: 'pathologist' });
  const target = String(mrn).toLowerCase();
  const loose = (wl.looseSlides || []).find((s) => String(s.patient?.mrn || '').toLowerCase() === target);
  if (loose) return loose.id;
  for (const c of (wl.rows || [])) {
    if (String(c.patient?.mrn || '').toLowerCase() !== target) continue;
    for (const part of (c.parts || [])) {
      for (const blk of (part.blocks || [])) {
        for (const sl of (blk.slides || [])) {
          if (sl.study?.id) return sl.study.id;
        }
      }
    }
  }
  throw new Error(`No whole-slide image found for patient MRN ${mrn}.`);
}

function positionLabels(n) {
  if (n === 1) return ['single'];
  if (n === 2) return ['top', 'bottom'];
  if (n === 3) return ['top', 'middle', 'bottom'];
  return Array.from({ length: n }, (_, i) => {
    const f = i / (n - 1);
    if (f < 0.2) return 'top';
    if (f < 0.45) return 'upper-middle';
    if (f <= 0.55) return 'middle';
    if (f < 0.8) return 'lower-middle';
    return 'bottom';
  });
}

function fillInteriorHoles(mask, w, h) {
  const bg = new Uint8Array(w * h);
  const q = new Int32Array(w * h);
  let head = 0; let tail = 0;
  const seed = (x, y) => {
    const i = y * w + x;
    if (!mask[i] && !bg[i]) { bg[i] = 1; q[tail++] = i; }
  };
  for (let x = 0; x < w; x += 1) { seed(x, 0); seed(x, h - 1); }
  for (let y = 0; y < h; y += 1) { seed(0, y); seed(w - 1, y); }
  while (head < tail) {
    const cur = q[head++];
    const x = cur % w; const y = (cur - x) / w;
    if (x > 0 && !mask[cur - 1] && !bg[cur - 1]) { bg[cur - 1] = 1; q[tail++] = cur - 1; }
    if (x < w - 1 && !mask[cur + 1] && !bg[cur + 1]) { bg[cur + 1] = 1; q[tail++] = cur + 1; }
    if (y > 0 && !mask[cur - w] && !bg[cur - w]) { bg[cur - w] = 1; q[tail++] = cur - w; }
    if (y < h - 1 && !mask[cur + w] && !bg[cur + w]) { bg[cur + w] = 1; q[tail++] = cur + w; }
  }
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i += 1) out[i] = bg[i] ? 0 : 1;
  return out;
}

const _rawTools = [
  {
    name: 'imaging_slide_quantify',
    description:
      'Calibrated quantitative whole-slide image (WSI) tissue fragment analyzer and annotator. Fetches pyramid tiles via the platform HTTP tile API, segments tissue fragments >= min_area_mm2 (default 0.5 mm2) using Otsu optical density, computes calibrated area_mm2, area_um2, perimeter_mm, bounding box, and top-to-bottom spatial labels (top/middle/bottom), returns a color-coded labeled PNG overlay for visual verification, and optionally saves calibrated level-0 polygon annotations directly onto the slide (on non-main branches).',
    inputSchema: {
      type: 'object',
      properties: {
        slide_id: { type: 'string', description: 'Whole-slide ImagingStudy ID (provide slide_id or mrn).' },
        mrn: { type: 'string', description: 'Patient MRN.' },
        min_area_mm2: { type: 'number', description: 'Minimum fragment area in mm2 to include (default 0.5).' },
        close_um: { type: 'number', description: 'Morphological closing radius in microns to bridge micro-clefts within a fragment without merging separate cores (default 45).' },
        fill_holes: { type: 'boolean', description: 'Fill interior white/lumen holes inside tissue fragment contours when computing contour area (default true; both filled and raw stained areas are reported).' },
        od_threshold: { type: 'number', description: 'Optional manual optical density threshold (0.02-0.5); omit for automatic Otsu threshold.' },
        save_annotations: { type: 'boolean', description: 'Persist each kept tissue fragment as a calibrated level-0 polygon annotation on the slide via /api/pathology/slides/:id/annotations (refused on main). Default: false.' },
        replace_existing_auto: { type: 'boolean', description: 'When save_annotations=true, remove prior auto-generated imaging_slide_quantify annotations before saving new ones (preserves human-drawn annotations). Default: true.' },
        include_polygons: { type: 'boolean', description: 'Include simplified level-0 polygon coordinates in JSON output. Default: false.' },
      },
    },
    run: async (args, h) => {
      const slideId = await resolveSlideId(h, { slide_id: args.slide_id, mrn: args.mrn });
      const info = await h.api(`/pathology/slides/${encodeURIComponent(slideId)}/info`, { role: 'pathologist' });
      const levels = info.levels || [];
      if (!levels.length) throw new Error(`Slide ${slideId} has no servable pyramid levels.`);

      // Choose the coarsest pyramid level whose width is at least 1200 px (or coarsest available)
      let chosen = levels[levels.length - 1];
      for (let i = levels.length - 1; i >= 0; i -= 1) {
        if (levels[i].width >= 1000) { chosen = levels[i]; break; }
      }

      // Fetch all tiles of chosen level in parallel via platform HTTP route
      const tileCoords = [];
      for (let ty = 0; ty < chosen.tilesDown; ty += 1) {
        for (let tx = 0; tx < chosen.tilesAcross; tx += 1) tileCoords.push([tx, ty]);
      }
      const rawTiles = new Array(tileCoords.length);
      let next = 0;
      async function tileWorker() {
        while (next < tileCoords.length) {
          const i = next++;
          const [tx, ty] = tileCoords[i];
          try {
            rawTiles[i] = await fetchBinary(h, `/pathology/slides/${encodeURIComponent(slideId)}/tiles/${chosen.level}/${tx}_${ty}.jpg`, { role: 'pathologist' });
          } catch {
            rawTiles[i] = null;
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(16, tileCoords.length) }, () => tileWorker()));
      const decoded = decodeJpegBatchRgb(rawTiles);

      // Stitch into downsampled working RGB canvas (~1200 px wide max for crisp speed & accuracy)
      const ds = Math.max(1, Math.ceil(chosen.width / 1400));
      const workW = Math.max(1, Math.floor(chosen.width / ds));
      const workH = Math.max(1, Math.floor(chosen.height / ds));
      const workRgb = new Uint8Array(workW * workH * 3).fill(255);
      const tw = info.tileWidth || 240;
      const th = info.tileLength || 240;

      for (let i = 0; i < tileCoords.length; i += 1) {
        const tile = decoded[i];
        if (!tile) continue;
        const [tx, ty] = tileCoords[i];
        const ox = tx * tw;
        const oy = ty * th;
        const yStart = Math.ceil(oy / ds);
        const yEnd = Math.min(workH, Math.ceil((oy + tile.height) / ds));
        const xStart = Math.ceil(ox / ds);
        const xEnd = Math.min(workW, Math.ceil((ox + tile.width) / ds));
        for (let wy = yStart; wy < yEnd; wy += 1) {
          const sy = Math.min(tile.height - 1, wy * ds - oy);
          if (sy < 0) continue;
          const dRow = wy * workW;
          const sRow = sy * tile.width;
          for (let wx = xStart; wx < xEnd; wx += 1) {
            const sx = Math.min(tile.width - 1, wx * ds - ox);
            if (sx < 0) continue;
            const si = (sRow + sx) * 3;
            const di = (dRow + wx) * 3;
            workRgb[di] = tile.data[si];
            workRgb[di + 1] = tile.data[si + 1];
            workRgb[di + 2] = tile.data[si + 2];
          }
        }
      }

      const scaleToLevel0X = info.width / workW;
      const scaleToLevel0Y = info.height / workH;
      const scaleToLevel0 = (scaleToLevel0X + scaleToLevel0Y) / 2;
      const mpp0 = info.mpp != null && info.mpp > 0 ? Number(info.mpp) : null;
      const mppWork = mpp0 ? mpp0 * scaleToLevel0 : null;
      const pxAreaUm2 = mppWork ? mppWork * mppWork : null;
      const pxAreaMm2 = pxAreaUm2 ? pxAreaUm2 / 1e6 : null;

      // Optical density computation + Otsu threshold
      const nPx = workW * workH;
      const od = new Uint8Array(nPx);
      const hist = new Array(256).fill(0);
      for (let i = 0; i < nPx; i += 1) {
        const v = Math.min(255, Math.round(((OD[workRgb[i * 3]] + OD[workRgb[i * 3 + 1]] + OD[workRgb[i * 3 + 2]]) / 3) * 255));
        od[i] = v;
        hist[v] += 1;
      }
      const otsuBin = Math.max(8, otsu(hist));
      const usedThresh = args.od_threshold != null && Number.isFinite(Number(args.od_threshold))
        ? Math.max(4, Math.min(240, Math.round(Number(args.od_threshold) * 255)))
        : otsuBin;

      const rawStainedMask = new Uint8Array(nPx);
      for (let i = 0; i < nPx; i += 1) rawStainedMask[i] = od[i] > usedThresh ? 1 : 0;

      // Morphological closing calibrated in microns
      const closeUm = Number.isFinite(Number(args.close_um)) ? Math.max(0, Number(args.close_um)) : 45;
      const closeIter = mppWork ? Math.min(8, Math.max(1, Math.round(closeUm / mppWork))) : 2;
      let mask = closeIter > 0 ? erode(dilate(rawStainedMask, workW, workH, closeIter), workW, workH, closeIter) : rawStainedMask;
      const doFillHoles = args.fill_holes !== false;
      if (doFillHoles) mask = fillInteriorHoles(mask, workW, workH);

      // Connected components
      const { labels, list } = components(mask, workW, workH);
      const minAreaMm2 = Number.isFinite(Number(args.min_area_mm2)) ? Math.max(0, Number(args.min_area_mm2)) : 0.5;
      const minPx = pxAreaMm2 ? Math.max(4, Math.round(minAreaMm2 / pxAreaMm2)) : Math.max(16, Math.round(nPx * 0.001));

      // Count stained pixels inside each component for transparent dual reporting (contour area vs stained tissue area)
      const stainedCounts = new Int32Array(list.length + 1);
      for (let i = 0; i < nPx; i += 1) {
        const cid = labels[i];
        if (cid && rawStainedMask[i]) stainedCounts[cid] += 1;
      }

      const keptRaw = [];
      const excluded = [];
      for (const c of list) {
        const maskAreaMm2 = pxAreaMm2 ? c.area * pxAreaMm2 : null;
        if (c.area < minPx) {
          if (c.area >= 8) {
            excluded.push({
              area_mm2: r3(maskAreaMm2),
              area_px_work: c.area,
              centroid_y_fraction: r3((c.sumY / c.area) / workH),
              reason: `Below min_area_mm2 threshold (${minAreaMm2} mm2)`,
            });
          }
          continue;
        }
        const rawBoundary = traceBoundary(labels, workW, workH, c.id, c);
        let polyWork = simplify(rawBoundary, 1.0);
        // Ensure polygon fits pathology-api.mjs max 2000 points
        if (polyWork.length > 1800) polyWork = simplify(rawBoundary, 2.5);
        const polyL0 = polyWork.map(([x, y]) => [Math.round(x * scaleToLevel0X), Math.round(y * scaleToLevel0Y)]);
        const polyAreaL0Px = polygonArea(polyL0);
        const polyAreaUm2 = mpp0 ? polyAreaL0Px * mpp0 * mpp0 : null;
        const polyAreaMm2 = polyAreaUm2 != null ? polyAreaUm2 / 1e6 : null;
        const perimMm = mpp0 ? (polygonPerimeter(polyL0) * mpp0) / 1000 : null;
        const stainedMm2 = pxAreaMm2 ? stainedCounts[c.id] * pxAreaMm2 : null;
        const cxWork = c.sumX / c.area;
        const cyWork = c.sumY / c.area;

        keptRaw.push({
          compId: c.id,
          cyWork, cxWork,
          polyWork, polyL0,
          bboxWork: [c.minX, c.minY, c.maxX, c.maxY],
          bboxL0: [Math.round(c.minX * scaleToLevel0X), Math.round(c.minY * scaleToLevel0Y), Math.round((c.maxX + 1) * scaleToLevel0X), Math.round((c.maxY + 1) * scaleToLevel0Y)],
          areaMm2: polyAreaMm2,
          maskAreaMm2,
          stainedMm2,
          areaUm2: polyAreaUm2,
          perimMm,
        });
      }

      // Sort top-to-bottom by vertical centroid
      keptRaw.sort((a, b) => a.cyWork - b.cyWork);
      const posLabels = positionLabels(keptRaw.length);

      const fragments = keptRaw.map((f, idx) => {
        const pal = PALETTE[idx % PALETTE.length];
        const bwMm = mpp0 ? ((f.bboxL0[2] - f.bboxL0[0]) * mpp0) / 1000 : null;
        const bhMm = mpp0 ? ((f.bboxL0[3] - f.bboxL0[1]) * mpp0) / 1000 : null;
        return {
          fragment_index: idx + 1,
          position: posLabels[idx],
          y_fraction: r3(f.cyWork / workH),
          area_mm2: r2(f.areaMm2),
          mask_area_mm2: r2(f.maskAreaMm2),
          stained_only_area_mm2: r2(f.stainedMm2),
          area_um2: f.areaUm2 != null ? Math.round(f.areaUm2) : null,
          perimeter_mm: r2(f.perimMm),
          centroid_px_level0: [Math.round(f.cxWork * scaleToLevel0X), Math.round(f.cyWork * scaleToLevel0Y)],
          bounding_box_px_level0: f.bboxL0,
          dimensions_mm: bwMm != null ? { width: r2(bwMm), height: r2(bhMm) } : null,
          vertex_count: f.polyL0.length,
          colour: pal.hex,
          ...(args.include_polygons ? { polygon_points_level0: f.polyL0 } : {}),
          _internal: { polyWork: f.polyWork, polyL0: f.polyL0, pal, areaUm2: f.areaUm2, areaMm2: f.areaMm2 },
        };
      });

      const totalAreaMm2 = mpp0 ? r2(fragments.reduce((s, f) => s + (f._internal.areaMm2 || 0), 0)) : null;
      const totalStainedMm2 = mpp0 ? r2(fragments.reduce((s, f) => s + (f.stained_only_area_mm2 || 0), 0)) : null;

      // Optional calibrated annotation persistence on non-main branch
      const savedAnnotations = [];
      let removedPriorAuto = 0;
      if (args.save_annotations) {
        assertWritableBranch(h, 'save slide annotations');
        if (args.replace_existing_auto !== false) {
          const existing = await h.api(`/api/pathology/slides/${encodeURIComponent(slideId)}/annotations`, { role: 'pathologist' });
          for (const a of (existing.annotations || [])) {
            if (String(a.method || '').startsWith('imaging_slide_quantify')) {
              await h.api(`/api/pathology/slides/${encodeURIComponent(slideId)}/annotations/${encodeURIComponent(a.id)}`, { method: 'DELETE', role: 'pathologist' });
              removedPriorAuto += 1;
            }
          }
        }
        for (const f of fragments) {
          const label = `Fragment ${f.fragment_index} (${f.position}): ${f.area_mm2 != null ? `${f.area_mm2} mm2` : 'uncalibrated'}`;
          const saved = await h.api(`/api/pathology/slides/${encodeURIComponent(slideId)}/annotations`, {
            method: 'POST',
            role: 'pathologist',
            body: {
              kind: 'polygon',
              points: f._internal.polyL0,
              areaUm2: f._internal.areaUm2 != null ? Math.round(f._internal.areaUm2 * 100) / 100 : undefined,
              label,
              class: `Tissue fragment (${f.position})`,
              colour: f.colour,
              method: 'imaging_slide_quantify (Otsu OD calibrated tissue segmentation)',
              params: { min_area_mm2: minAreaMm2, close_um: closeUm, fill_holes: doFillHoles, od_threshold: r3(usedThresh / 255) },
            },
          });
          savedAnnotations.push({
            annotation_id: `Observation/${saved.id}`,
            fragment_index: f.fragment_index,
            position: f.position,
            area_mm2: f.area_mm2,
            area_um2: saved.value,
            label,
          });
        }
      }

      // Render labeled visual verification PNG
      const outW = Math.min(1100, workW);
      const outScale = outW / workW;
      const outH = Math.round(workH * outScale);
      const hdrH = 26;
      const canvas = new Canvas2D(outW, outH + hdrH, [18, 22, 30, 255]);
      canvas.fillRect(0, 0, outW, hdrH, [20, 28, 42, 255]);
      canvas.drawText(8, 8, `${info.description || slideId} | N=${fragments.length} (> ${minAreaMm2}MM2) | TOTAL: ${totalAreaMm2 ?? '?'} MM2 | MPP:${mpp0 ?? 'N/A'}`, [230, 240, 255, 255], { bg: null });
      canvas.blitRgb(workRgb, workW, workH, 0, hdrH, outW, outH);

      for (const f of fragments) {
        const pts = f._internal.polyWork.map(([x, y]) => [x * outScale, hdrH + y * outScale]);
        canvas.drawPolygon(pts, f._internal.pal.rgba, 2);
        const cx = (f.centroid_px_level0[0] / scaleToLevel0X) * outScale;
        const cy = hdrH + (f.centroid_px_level0[1] / scaleToLevel0Y) * outScale;
        const txt = `#${f.fragment_index} ${f.position.toUpperCase()} ${f.area_mm2 ?? '?'}MM2`;
        canvas.drawText(Math.max(4, Math.min(outW - txt.length * 6 - 8, cx - (txt.length * 3))), Math.max(hdrH + 4, cy - 5), txt, [255, 255, 255, 255], { bg: [0, 0, 0, 210], pad: 2 });
      }
      // 2.0 mm scale bar at bottom-left
      if (mppWork) {
        const barPx = (2000 / mppWork) * outScale;
        if (barPx > 15 && barPx < outW * 0.5) {
          canvas.fillRect(10, hdrH + outH - 28, barPx + 14, 22, [0, 0, 0, 190]);
          canvas.drawLine(17, hdrH + outH - 12, 17 + barPx, hdrH + outH - 12, [255, 255, 255, 255], 2);
          canvas.drawText(17, hdrH + outH - 24, '2.0 MM', [255, 255, 255, 255], { bg: null });
        }
      }

      const cleanFragments = fragments.map(({ _internal, ...rest }) => rest);
      return mcpResult({
        branch: h.branch,
        slide_id: slideId,
        provenance: `ImagingStudy/${slideId}`,
        patient_ref: info.patient || null,
        description: info.description || null,
        calibration: {
          width_px_level0: info.width,
          height_px_level0: info.height,
          mpp_um_per_px: mpp0,
          magnification: info.magnification || null,
          calibration_missing: mpp0 == null,
          pyramid_level_used: chosen.level,
          working_resolution_px: [workW, workH],
        },
        parameters: {
          min_area_mm2: minAreaMm2,
          close_um: closeUm,
          fill_holes: doFillHoles,
          od_threshold: r3(usedThresh / 255),
          otsu_auto_threshold: r3(otsuBin / 255),
        },
        fragment_count: cleanFragments.length,
        total_area_mm2: totalAreaMm2,
        total_stained_only_area_mm2: totalStainedMm2,
        fragments: cleanFragments,
        excluded_subthreshold_pieces: excluded.slice(0, 25),
        excluded_subthreshold_count: excluded.length,
        ...(args.save_annotations ? {
          annotations_saved: savedAnnotations,
          prior_auto_annotations_replaced: removedPriorAuto,
        } : {}),
      }, [canvas.toPng()]);
    },
  },
];


const _KEEP_MAP = {"imaging_slide_quantify": "pathology_slide_quantify"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
