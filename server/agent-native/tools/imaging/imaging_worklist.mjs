// Unified PACS + Pathology worklist query tool removing worklist truncation,
// horizontal clipping, modality-routing confusion, and hidden draft/metadata traps.
import { fetchAllPacsStudies } from './_core.mjs';

const PROJ_RE = /\b(PA|AP|LL|LAT|LATERAL|PORTABLE\s*AP|FRONTAL)\b/i;

function projectionHint(study) {
  const s = (study.series || []).map((x) => `${x.description || ''}`).join(' ').trim();
  const m = PROJ_RE.exec(s) || PROJ_RE.exec(study.description || '');
  if (!m) return null;
  const tok = m[1].toUpperCase();
  if (tok === 'LL' || tok.startsWith('LAT')) return 'LATERAL';
  if (tok.includes('AP')) return 'AP';
  if (tok === 'PA') return 'PA';
  return tok;
}

const _rawTools = [
  {
    name: 'imaging_worklist_query',
    description:
      'Query ALL radiology (PACS) and whole-slide pathology studies on the active branch without the 10-per-modality UI truncation. Filter by MRN(s), accession, study_id, modality (DX/CT/MR/US/SM/XR), or status (unread/draft/read). Surfaces pre-flight workflow warnings (e.g., SM slide leaked into PACS, missing accession/demographics, projection mismatch vs immediate prior, existing draft reports).',
    inputSchema: {
      type: 'object',
      properties: {
        mrn: { type: 'string', description: 'Filter to a single patient MRN.' },
        mrns: { type: 'array', items: { type: 'string' }, description: 'Filter to a list of patient MRNs.' },
        accession: { type: 'string', description: 'Filter by exact accession number.' },
        study_id: { type: 'string', description: 'Filter by ImagingStudy ID or StudyInstanceUID.' },
        modality: { type: 'string', description: 'Modality filter: CT, DX, XR, MR, US, NM, SM, or All.' },
        status: { type: 'string', enum: ['all', 'unread', 'draft', 'read', 'unreported'], description: 'Report status filter (unreported = unread + draft). Default: all.' },
        include_pathology: { type: 'boolean', description: 'Include pathology cases and loose WSI slides from /api/pathology/worklist. Default: true.' },
        limit: { type: 'integer', description: 'Max studies to return (default 100, max 500).' },
      },
    },
    run: async (args, h) => {
      const [pacsRows, pathWl] = await Promise.all([
        fetchAllPacsStudies(h),
        args.include_pathology === false
          ? Promise.resolve(null)
          : h.api('/api/pathology/worklist?queue=all&all=1', { role: 'pathologist' }).catch(() => null),
      ]);

      const byId = new Map(pacsRows.map((r) => [r.id, r]));
      const mrnSet = new Set([
        ...(args.mrn ? [String(args.mrn).toLowerCase()] : []),
        ...(Array.isArray(args.mrns) ? args.mrns.map((x) => String(x).toLowerCase()) : []),
      ]);

      const filterMod = args.modality && args.modality !== 'All' ? String(args.modality).toUpperCase() : null;
      const statusFilter = args.status || 'all';

      let rows = pacsRows.filter((r) => {
        if (args.study_id && r.id !== args.study_id && r.studyUid !== args.study_id) return false;
        if (args.accession && String(r.accession || '').toLowerCase() !== String(args.accession).toLowerCase()) return false;
        if (mrnSet.size && !mrnSet.has(String(r.patient?.mrn || '').toLowerCase())) return false;
        if (filterMod) {
          const isXr = ['DX', 'CR', 'XR'].includes(r.modality);
          if (filterMod === 'XR') { if (!isXr) return false; }
          else if (r.modality !== filterMod) return false;
        }
        if (statusFilter === 'unreported' && r.status === 'read') return false;
        if (['unread', 'draft', 'read'].includes(statusFilter) && r.status !== statusFilter) return false;
        return true;
      });

      rows.sort((a, b) => String(b.started || '').localeCompare(String(a.started || '')));
      const limit = Math.min(Math.max(Number(args.limit) || 100, 1), 500);
      const totalMatched = rows.length;
      rows = rows.slice(0, limit);

      const studies = rows.map((r) => {
        const warnings = [];
        const proj = projectionHint(r);
        const prior = r.priorId ? byId.get(r.priorId) : null;
        const priorProj = prior ? projectionHint(prior) : null;
        if (r.modality === 'SM') warnings.push('Whole-slide microscopy (SM) belongs in Pathology viewer / imaging_slide_quantify, not PACS DICOM viewer.');
        if (!r.accession) warnings.push('Missing AccessionNumber in DICOM header.');
        if (r.status === 'draft') warnings.push(`Pre-existing preliminary draft DiagnosticReport/${r.reportId}; inspect before finalizing (may contain template placeholders or critical flag).`);
        if (proj && priorProj && ((proj === 'LATERAL') !== (priorProj === 'LATERAL'))) {
          warnings.push(`Projection mismatch vs immediate prior: current is ${proj} while prior (${prior.accession || prior.id}) is ${priorProj}.`);
        }
        if (prior && prior.status !== 'read') {
          warnings.push(`Immediate prior (${prior.accession || prior.id}) is also ${prior.status} (unreported).`);
        }
        return {
          study_id: r.id,
          provenance: `ImagingStudy/${r.id}`,
          study_uid: r.studyUid,
          accession: r.accession || null,
          modality: r.modality,
          viewer_app: r.modality === 'SM' ? 'pathology' : 'pacs',
          started: r.started || null,
          description: r.description || null,
          body_part: r.bodyPart || null,
          priority: r.priority || 'routine',
          status: r.status,
          report_id: r.reportId ? `DiagnosticReport/${r.reportId}` : null,
          prior_study_id: r.priorId || null,
          projection_hint: proj,
          series_count: r.seriesCount,
          instance_count: r.instanceCount,
          patient: r.patient ? {
            id: `Patient/${r.patient.id}`,
            mrn: r.patient.mrn || null,
            name: r.patient.name || null,
            sex: r.patient.gender || null,
            birth_date: r.patient.birthDate || null,
          } : null,
          series: (r.series || []).map((s) => ({
            uid: s.uid,
            number: s.number,
            modality: s.modality,
            description: s.description || null,
            instances: s.instances,
            compression: s.compression || null,
          })),
          warnings,
        };
      });

      const looseSlides = (pathWl?.looseSlides || []).filter((s) => {
        if (args.study_id && s.id !== args.study_id) return false;
        if (mrnSet.size && !mrnSet.has(String(s.patient?.mrn || '').toLowerCase())) return false;
        return true;
      }).map((s) => ({
        slide_id: s.id,
        provenance: `ImagingStudy/${s.id}`,
        name: s.name,
        description: s.description,
        patient: s.patient ? { id: `Patient/${s.patient.id}`, mrn: s.patient.mrn, name: s.patient.name } : null,
        width_px: s.width,
        height_px: s.height,
        levels: s.levels,
        received_at: s.receivedAt,
        has_case: false,
      }));

      const modalityCounts = {};
      const statusCounts = { unread: 0, draft: 0, read: 0 };
      for (const r of pacsRows) {
        modalityCounts[r.modality] = (modalityCounts[r.modality] || 0) + 1;
        if (statusCounts[r.status] != null) statusCounts[r.status] += 1;
      }

      return {
        branch: h.branch,
        total_in_worklist: pacsRows.length,
        total_matched: totalMatched,
        returned: studies.length,
        worklist_summary: { by_modality: modalityCounts, by_status: statusCounts },
        studies,
        ...(pathWl ? {
          pathology_cases: (pathWl.rows || []).length,
          pathology_loose_slides: looseSlides,
        } : {}),
      };
    },
  },
];


const _KEEP_MAP = {"imaging_worklist_query": "imaging_worklist_query"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
