// 3D CT/MR Volume Slice Indexer, Multi-Window Contact-Sheet Montage,
// Axial MIP Slab Generator, and Coronal/Sagittal MPR Reconstructor.
import {
  resolveStudy, loadSeriesVolume, resolveWindow, frameToRgba,
  edgeLaterality, Canvas2D, mcpResult,
} from './_core.mjs';

function computeMipFrame(vol, centerIdx, slabMm) {
  const halfSlices = Math.max(0, Math.round((slabMm / (vol.zSpacing || 1)) / 2));
  if (halfSlices === 0) return vol.slices[centerIdx].frame;
  const lo = Math.max(0, centerIdx - halfSlices);
  const hi = Math.min(vol.slices.length - 1, centerIdx + halfSlices);
  const base = vol.slices[centerIdx];
  const n = vol.rows * vol.columns;
  const out = new Float32Array(n).fill(-32768);
  for (let z = lo; z <= hi; z += 1) {
    const s = vol.slices[z];
    const f = s.frame;
    const sl = s.meta.slope ?? 1;
    const ic = s.meta.intercept ?? 0;
    for (let i = 0; i < n; i += 1) {
      const v = f[i] * sl + ic;
      if (v > out[i]) out[i] = v;
    }
  }
  // Return HU array directly with slope=1, intercept=0 meta override
  return { huFrame: out, meta: { ...base.meta, slope: 1, intercept: 0 } };
}

function buildMprSlice(vol, plane, index, slabMm = 0) {
  const nz = vol.slices.length;
  const rows = vol.rows;
  const cols = vol.columns;
  const half = slabMm > 0 ? Math.max(0, Math.round((slabMm / (vol.rowSpacing || 1)) / 2)) : 0;
  if (plane === 'coronal') {
    const y0 = Math.max(0, Math.min(rows - 1, index));
    const yLo = Math.max(0, y0 - half);
    const yHi = Math.min(rows - 1, y0 + half);
    const out = new Float32Array(nz * cols).fill(-32768);
    // Top of coronal image = superior (highest z index = nz - 1)
    for (let z = 0; z < nz; z += 1) {
      const s = vol.slices[nz - 1 - z];
      const f = s.frame;
      const sl = s.meta.slope ?? 1;
      const ic = s.meta.intercept ?? 0;
      for (let x = 0; x < cols; x += 1) {
        let best = -32768;
        for (let y = yLo; y <= yHi; y += 1) {
          const v = f[y * cols + x] * sl + ic;
          if (v > best) best = v;
        }
        out[z * cols + x] = best;
      }
    }
    return {
      frame: out,
      meta: { ...vol.slices[0].meta, rows: nz, columns: cols, slope: 1, intercept: 0 },
      aspect: (nz * (vol.zSpacing || 1)) / (cols * (vol.columnSpacing || 1)),
    };
  }
  // sagittal
  const x0 = Math.max(0, Math.min(cols - 1, index));
  const xLo = Math.max(0, x0 - half);
  const xHi = Math.min(cols - 1, x0 + half);
  const out = new Float32Array(nz * rows).fill(-32768);
  for (let z = 0; z < nz; z += 1) {
    const s = vol.slices[nz - 1 - z];
    const f = s.frame;
    const sl = s.meta.slope ?? 1;
    const ic = s.meta.intercept ?? 0;
    for (let y = 0; y < rows; y += 1) {
      let best = -32768;
      for (let x = xLo; x <= xHi; x += 1) {
        const v = f[y * cols + x] * sl + ic;
        if (v > best) best = v;
      }
      out[z * rows + y] = best;
    }
  }
  return {
    frame: out,
    meta: { ...vol.slices[0].meta, rows: nz, columns: rows, slope: 1, intercept: 0 },
    aspect: (nz * (vol.zSpacing || 1)) / (rows * (vol.rowSpacing || 1)),
  };
}

const _rawTools = [
  {
    name: 'imaging_ct_volume_index',
    description:
      'Index a CT/MR study matching the PACS viewer slice ordering (ImagePositionPatient[2] ascending; slice_position_mm = SliceLocation ?? IPP[2]) with calibrated spacing and DICOM LPS R/L orientation, AND optionally render multi-window axial contact sheets (with optional MIP slabs) or coronal/sagittal MPR reconstructions with frame # and Loc mm stamped on every tile.',
    inputSchema: {
      type: 'object',
      properties: {
        study_id: { type: 'string', description: 'ImagingStudy ID (provide study_id, mrn, or accession).' },
        mrn: { type: 'string', description: 'Patient MRN.' },
        accession: { type: 'string', description: 'Study accession number.' },
        series_uid: { type: 'string', description: 'Optional SeriesInstanceUID (defaults to series with most instances).' },
        include_slice_table: { type: 'boolean', description: 'Return full per-slice array of {frame_index, viewer_image_number, slice_position_mm, instance_number}. Default: false (set true when needed).' },
        render_montage: { type: 'boolean', description: 'Render a multi-slice contact-sheet PNG. Default: true.' },
        plane: { type: 'string', enum: ['axial', 'coronal', 'sagittal'], description: 'Reconstruction plane. Default: axial.' },
        window: {
          description: 'Window preset string ("lung", "mediastinum", "soft_tissue", "ctpa", "bone", "liver", "brain", "auto") or object {center, width}. Default: soft_tissue.',
        },
        start_frame: { type: 'integer', description: 'Start 0-based frame_index (axial) or coordinate index (coronal/sagittal).' },
        end_frame: { type: 'integer', description: 'End 0-based frame_index (inclusive).' },
        z_min_mm: { type: 'number', description: 'Filter axial range by minimum slice_position_mm.' },
        z_max_mm: { type: 'number', description: 'Filter axial range by maximum slice_position_mm.' },
        count: { type: 'integer', description: 'Number of tiles to sample evenly across range (1-36, default 16).' },
        mip_thickness_mm: { type: 'number', description: 'Optional MIP slab thickness in mm (e.g., 10 for lung nodules or pulmonary arteries). Default: 0 (thin slice).' },
        tile_size: { type: 'integer', description: 'Pixel size per tile (160-512, default 256).' },
      },
    },
    run: async (args, h) => {
      const study = await resolveStudy(h, { study_id: args.study_id, mrn: args.mrn, accession: args.accession, modality: args.study_id || args.accession ? undefined : 'CT' });
      const vol = await loadSeriesVolume(h, study, args.series_uid || null);
      const lat = edgeLaterality(vol.iop);
      const locs = vol.slices.map((s) => s.slicePositionMm).filter((v) => v != null);
      const zMinAll = locs.length ? Math.min(...locs) : null;
      const zMaxAll = locs.length ? Math.max(...locs) : null;

      const plane = args.plane || 'axial';
      const win = resolveWindow(args.window || 'soft_tissue');
      const slabMm = Math.max(0, Number(args.mip_thickness_mm) || 0);
      const pngs = [];
      const renderedTiles = [];

      if (args.render_montage !== false) {
        let indices = [];
        const totalAxis = plane === 'axial' ? vol.slices.length : plane === 'coronal' ? vol.rows : vol.columns;
        let lo = Number.isInteger(args.start_frame) ? Math.max(0, args.start_frame) : 0;
        let hi = Number.isInteger(args.end_frame) ? Math.min(totalAxis - 1, args.end_frame) : totalAxis - 1;

        if (plane === 'axial' && (args.z_min_mm != null || args.z_max_mm != null)) {
          const zLo = args.z_min_mm != null ? Number(args.z_min_mm) : -Infinity;
          const zHi = args.z_max_mm != null ? Number(args.z_max_mm) : Infinity;
          const matching = vol.slices.filter((s) => s.slicePositionMm != null && s.slicePositionMm >= zLo && s.slicePositionMm <= zHi);
          if (matching.length) {
            lo = matching[0].frameIndex;
            hi = matching[matching.length - 1].frameIndex;
          }
        }
        if (plane !== 'axial' && args.start_frame == null && args.end_frame == null) {
          // Focus central 60% of body for coronal/sagittal MPR
          lo = Math.floor(totalAxis * 0.2);
          hi = Math.floor(totalAxis * 0.8);
        }

        const wantCount = Math.min(Math.max(Number(args.count) || 16, 1), 36);
        const span = Math.max(0, hi - lo);
        const actualCount = Math.min(wantCount, span + 1);
        for (let k = 0; k < actualCount; k += 1) {
          const idx = actualCount === 1 ? Math.round((lo + hi) / 2) : Math.round(lo + (k * span) / (actualCount - 1));
          indices.push(idx);
        }

        const colsGrid = Math.ceil(Math.sqrt(indices.length));
        const rowsGrid = Math.ceil(indices.length / colsGrid);
        const tileW = Math.min(Math.max(Number(args.tile_size) || (indices.length <= 9 ? 320 : 240), 160), 512);
        const tileH = plane === 'axial' ? tileW : Math.min(512, Math.max(160, Math.round(tileW * ((vol.slices.length * (vol.zSpacing || 1)) / ((plane === 'coronal' ? vol.columns : vol.rows) * (vol.columnSpacing || 1))))));
        const hdrH = 18;
        const pad = 4;
        const topBanner = 22;
        const canvas = new Canvas2D(colsGrid * (tileW + pad) + pad, topBanner + rowsGrid * (tileH + hdrH + pad) + pad, [10, 14, 22, 255]);

        canvas.fillRect(0, 0, canvas.width, topBanner, [20, 28, 42, 255]);
        canvas.drawText(6, 7, `${study.patient?.mrn || study.id} | ${plane.toUpperCase()} ${win ? win.name : 'AUTO'}${slabMm > 0 ? ` MIP ${slabMm}MM` : ''} | ${lat.imageLeft}-IMG-${lat.imageRight} | N=${vol.slices.length}`, [220, 235, 255, 255], { bg: null });

        for (let t = 0; t < indices.length; t += 1) {
          const idx = indices[t];
          const gx = t % colsGrid;
          const gy = Math.floor(t / colsGrid);
          const x0 = pad + gx * (tileW + pad);
          const y0 = topBanner + pad + gy * (tileH + hdrH + pad);
          canvas.fillRect(x0, y0, tileW, hdrH, [24, 32, 46, 255]);

          if (plane === 'axial') {
            const s = vol.slices[idx];
            const mip = slabMm > 0 ? computeMipFrame(vol, idx, slabMm) : null;
            const rgba = mip ? frameToRgba(mip.huFrame, mip.meta, win) : frameToRgba(s.frame, s.meta, win);
            canvas.blitRgba(rgba, vol.columns, vol.rows, x0, y0 + hdrH, tileW, tileH);
            const locStr = s.slicePositionMm != null ? `${s.slicePositionMm.toFixed(1)}MM` : 'N/A';
            canvas.drawText(x0 + 4, y0 + 5, `F:${s.frameIndex} IM:${s.viewerImageNumber} LOC:${locStr}`, [255, 230, 120, 255], { bg: null });
            canvas.drawText(x0 + 3, y0 + hdrH + 4, lat.imageLeft, [120, 230, 255, 255], { bg: [0, 0, 0, 150], pad: 1 });
            canvas.drawText(x0 + tileW - 11, y0 + hdrH + 4, lat.imageRight, [120, 230, 255, 255], { bg: [0, 0, 0, 150], pad: 1 });
            renderedTiles.push({ tile: t + 1, frame_index: s.frameIndex, viewer_image_number: s.viewerImageNumber, slice_position_mm: s.slicePositionMm });
          } else {
            const mpr = buildMprSlice(vol, plane, idx, slabMm);
            const rgba = frameToRgba(mpr.frame, mpr.meta, win);
            canvas.blitRgba(rgba, mpr.meta.columns, mpr.meta.rows, x0, y0 + hdrH, tileW, tileH);
            canvas.drawText(x0 + 4, y0 + 5, `${plane.slice(0, 3).toUpperCase()} IDX:${idx}/${totalAxis}`, [255, 230, 120, 255], { bg: null });
            if (plane === 'coronal') {
              canvas.drawText(x0 + 3, y0 + hdrH + 4, lat.imageLeft, [120, 230, 255, 255], { bg: [0, 0, 0, 150], pad: 1 });
              canvas.drawText(x0 + tileW - 11, y0 + hdrH + 4, lat.imageRight, [120, 230, 255, 255], { bg: [0, 0, 0, 150], pad: 1 });
            }
            renderedTiles.push({ tile: t + 1, plane, index: idx });
          }
        }
        pngs.push(canvas.toPng());
      }

      return mcpResult({
        branch: h.branch,
        study_id: study.id,
        provenance: `ImagingStudy/${study.id}`,
        patient_mrn: study.patient?.mrn || null,
        accession: study.accession || null,
        description: study.description || null,
        series_uid: vol.seriesUid,
        series_description: vol.seriesDescription || null,
        modality: vol.modality,
        slice_count: vol.slices.length,
        dimensions_px: { rows: vol.rows, columns: vol.columns },
        pixel_spacing_mm: vol.rowSpacing && vol.columnSpacing ? { row: vol.rowSpacing, column: vol.columnSpacing } : null,
        z_spacing_mm: vol.zSpacing ? Math.round(vol.zSpacing * 1000) / 1000 : null,
        z_range_mm: { min: zMinAll, max: zMaxAll },
        orientation: {
          iop: vol.iop,
          image_left_is_patient: lat.imageLeft === 'R' ? 'right' : 'left',
          image_right_is_patient: lat.imageRight === 'L' ? 'left' : 'right',
        },
        window_applied: win || { name: 'Auto' },
        mip_thickness_mm: slabMm,
        rendered_tiles: renderedTiles,
        ...(args.include_slice_table ? {
          slices: vol.slices.map((s) => ({
            frame_index: s.frameIndex,
            viewer_image_number: s.viewerImageNumber,
            slice_position_mm: s.slicePositionMm,
            instance_number: s.instanceNumber,
            sop_uid: s.sopUid,
          })),
        } : {}),
        note: 'Contact sheet tiles are overview images. Use imaging_ct_slice_inspect for full-resolution multi-window crops, calibrated HU ROI statistics, and mm measurements.',
      }, pngs);
    },
  },
];


const _KEEP_MAP = {"imaging_ct_volume_index": "imaging_ct_volume_index"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
