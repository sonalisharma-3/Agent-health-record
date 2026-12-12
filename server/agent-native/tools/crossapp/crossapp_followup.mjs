import { search, ref } from './_cohort.mjs';

const fields = {
  DiagnosticReport:['code','status','conclusion','issued','imagingStudy'],
  ServiceRequest:['code','status','intent','authoredOn','occurrenceDateTime','reasonReference','supportingInfo','basedOn'],
  Task:['status','code','description','owner','focus','basedOn','restriction'],
  Communication:['status','sent','recipient','sender','subject','about','basedOn','payload']
};
const _rawTools = [{
  name:'crossapp_followup_review',
  description:'Collect one practice patient’s imaging report statuses, orders, task ownership, message recipients and hospital-side authorization statuses. Keeps explicit references and unavailable sections for hand-off review.',
  inputSchema:{type:'object',required:['mrn'],properties:{mrn:{type:'string'}}},
  async run({mrn},h) {
    if (!h.branch || h.branch === 'main') throw Error('Use a practice branch for insurance status review');
    const patients = await search(h,'Patient',{identifier:'urn:hospital-desktop:mrn|'+mrn});
    if (patients.length !== 1) throw Error('Expected one visible chart for this MRN');
    const p = patients[0];
    const sections = {};
    for (const [type,keys] of Object.entries(fields)) {
      try {
        const records = await search(h,type,{patient:p.id});
        sections[type] = records.map(r=>({source:ref(r),version:r.meta?.versionId,...Object.fromEntries(keys.map(k=>[k,r[k] ?? null]))}));
      } catch(e) {sections[type]={error:e.message};}
    }
    try {
      const rows=await h.api('/api/ins/auth?'+new URLSearchParams({patient:p.id}));
      sections.authorizations=rows.filter(r=>r.patient===p.id).map(r=>({...r, source:'/api/ins/auth/'+encodeURIComponent(r.id)}));
    } catch(e) {sections.authorizations={error:e.message};}
    return {branch:h.branch,mrn,patient:ref(p),sections,interpretation:'Review explicit references and service codes to establish relationships. An empty section means no matching visible records.'};
  }
}];


const _KEEP_MAP = {"crossapp_followup_review": "crossapp_followup_review"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
