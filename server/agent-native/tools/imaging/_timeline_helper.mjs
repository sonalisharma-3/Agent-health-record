import { requireApp } from './_access.mjs';
export function textReport(r) {
  if (!r) return null;
  return {
    source: `DiagnosticReport/${r.id}`, version: r.meta?.versionId ?? null, status: r.status,
    issued: r.issued ?? null, conclusion: r.conclusion || null,
    sections: (r.extension || []).filter(e => e.valueString).map(e => ({ field: e.url, text: e.valueString })),
    documents: (r.presentedForm || []).map(f => ({
      type: f.contentType, url: f.url ?? null,
      text: f.data && /^text\/plain\b/i.test(f.contentType) ? Buffer.from(f.data, 'base64').toString('utf8') : null
    }))
  };
}

export const tools = [{
  name: 'imaging_timeline',
  description: 'Retrieve all PACS studies for one exact MRN, oldest first, with series IDs, documented reports and addenda. A null report means unavailable.',
  inputSchema: { type: 'object', required: ['mrn'], properties: { mrn: { type: 'string' } } },
  async run({ mrn }, h) {
    requireApp(h.role,'pacs');
    if (typeof mrn !== 'string' || !mrn.trim()) throw Error('Enter an exact MRN');
    const source = '/api/pacs/worklist?queue=all&all=1';
    const { rows } = await h.api(source);
    const studies = rows.filter(r => r.patient?.mrn === mrn.trim());
    if (new Set(studies.map(r => r.patient.id)).size > 1) throw Error('MRN matches multiple patients');
    studies.sort((a,b) => (a.started || '~').localeCompare(b.started || '~') || a.id.localeCompare(b.id));
    const exams = [];
    for (const s of studies) {
      const detail = await h.api('/api/pacs/studies/' + encodeURIComponent(s.id));
      exams.push({ source: 'ImagingStudy/' + s.id, studyId: s.id, started: s.started, accession: s.accession || null,
        modality: s.modality, bodyPart: s.bodyPart || null, description: s.description, studyUid: s.studyUid,
        pacsPriorId: s.priorId, series: s.series, report: textReport(detail.report), addenda: detail.addenda.map(textReport) });
    }
    return { branch: h.branch, source, mrn, exams, chronology: 'Undated studies last. Equal timestamps do not establish sequence. PACS prior matches modality and body part.' };
  }
}];
