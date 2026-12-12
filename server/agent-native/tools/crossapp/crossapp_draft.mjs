import { createHash } from 'node:crypto';
import { search, ref } from './_cohort.mjs';
const _rawTools = [{
  name:'crossapp_draft_diagnosis_note',
  description:'Save a preliminary chart note on a practice branch for a reviewer-selected set of documented diagnoses. Verifies the patient and condition IDs, includes recorded coding and source versions, returns the chart document reference.',
  inputSchema:{type:'object',required:['mrn','title','conditionIds'],properties:{
    mrn:{type:'string'},title:{type:'string',minLength:1,maxLength:160},
    conditionIds:{type:'array',minItems:1,maxItems:100,items:{type:'string'}}
  }},
  async run({mrn,title,conditionIds},h) {
    if (!h.branch || h.branch === 'main') throw Error('Select a practice-copy branch to draft a chart note');
    if (!mrn || typeof title !== 'string' || !title.trim() || title.length > 160 ||
        !Array.isArray(conditionIds) || !conditionIds.length || conditionIds.length > 100 ||
        conditionIds.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9.-]{1,64}$/.test(id))) throw Error('Invalid note inputs');
    const patients = await search(h,'Patient',{identifier:'urn:hospital-desktop:mrn|'+mrn});
    if (patients.length !== 1) throw Error('A unique patient must match the MRN');
    const p=patients[0], ids=[...new Set(conditionIds)].sort();
    const rows=await search(h,'Condition',{patient:p.id,_id:ids.join(',')});
    if (rows.length !== ids.length || rows.some(c=>c.subject?.reference !== ref(p) || !ids.includes(c.id))) throw Error('Selected conditions could not all be verified in this chart');
    rows.sort((a,b)=>a.id.localeCompare(b.id));
    const lines = rows.map(c => {
      const codes=(c.code?.coding || []).map(k=>[k.display,k.code,k.system].filter(Boolean).join(' | '));
      const state = c.verificationStatus?.text || c.verificationStatus?.coding?.map(k=>k.code).join(', ') || 'not documented';
      return [c.code?.text,...codes,'Verification: '+state,'Encounter: '+(c.encounter?.reference || 'not documented'),
        'Source: '+ref(c)+' (version '+(c.meta?.versionId || 'not documented')+')'].filter(Boolean).join('\n');
    });
    const narrative = [title.trim(),'Patient MRN '+mrn,'Documented diagnoses selected for review',...lines].join('\n\n');
    const key=createHash('sha256').update(JSON.stringify([h.branch,h.role,p.id,narrative])).digest('hex');
    const doc=await h.api('/fhir/R4/DocumentReference',{method:'POST',headers:{'Idempotency-Key':key},body:{
      resourceType:'DocumentReference', status:'current', docStatus:'preliminary', subject:{reference:ref(p)},date:new Date().toISOString(),
      author:[{display:'Agent ('+h.role+')'}],description:title.trim(),type:{coding:[{system:'http://loinc.org',code:'11506-3',display:'Progress note'}]},
      context:{related:rows.map(c=>({reference:ref(c)}))},
      content:[{attachment:{contentType:'text/plain',data:Buffer.from(narrative).toString('base64')}}]
    }});
    return {branch:h.branch,patient:ref(p),source:ref(doc),status:doc.docStatus,conditions:rows.map(ref)};
  }
}];


const _KEEP_MAP = {"crossapp_draft_diagnosis_note": "crossapp_draft_diagnosis_note"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
