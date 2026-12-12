import {schema,string,day,practice,patientId} from './_common.mjs';
const labels=r=>[r.code?.text,...(r.code?.coding||[]).flatMap(c=>[c.code,c.display])].filter(Boolean);
const lower=s=>s.toLowerCase().replace(/\./g,'');
function row(r) {
  return {source:r.resourceType+'/'+r.id,label:labels(r),date:r.effectiveDateTime??r.effectivePeriod?.start??r.onsetDateTime??r.recordedDate??null,
    quantity:r.valueQuantity??null,text:r.valueString??r.valueCodeableConcept?.text??null,status:r.verificationStatus??r.status??null,
    specimen:r.specimen?.reference??null,encounter:r.encounter?.reference??null};
}
const _rawTools =[{
  name:'insurance_evidence',description:'Retrieve date-bounded clinical evidence, versioned authorization criteria, chart inventory and optional same-specimen percentage calculations. Returns candidates for clinician review.',
  inputSchema:schema({mrn:string,code:string,clinicalDate:string,serviceDate:string,terms:{type:'array',items:string},ratio:schema({numerator:string,denominator:string})},['mrn','code','clinicalDate','serviceDate']),
  async run({mrn,code,clinicalDate,serviceDate,terms=[],ratio},h){
    practice(h); day(clinicalDate);day(serviceDate);
    if(!['physician','nurse','administrator'].includes(h.role)) throw Error('Clinical chart review requires a clinical role');
    const patient=await patientId(mrn,h);
    const [need,chart]=await Promise.all([
      h.api('/api/ins/auth/need',{method:'POST',body:{patient,serviceDate,services:[{code}]}}),
      h.fhir('Patient/'+encodeURIComponent(patient)+'/$everything')]);
    const records=chart.entry.map(e=>e.resource);
    const inventory={};for(const r of records) inventory[r.resourceType]=(inventory[r.resourceType]||0)+1;
    const policy=need.policy ? await h.api('/api/ins/policies/'+encodeURIComponent(need.policy.id)+'?version='+encodeURIComponent(need.policy.version)):null;
    const candidates=records.filter(r=>['Observation','Condition'].includes(r.resourceType)).map(row)
      .filter(r=>!['entered-in-error','cancelled'].includes(r.status) && (!r.date||r.date.slice(0,10)<=clinicalDate))
      .sort((a,b)=>(b.date||'').localeCompare(a.date||''));
    const select=(matches)=>{const found=candidates.filter(matches);return {count:found.length,latest:found.slice(0,12),review:found.length?'Review units, timing, status and policy wording':'not documented in searched structured records'};};
    const criteria=(policy?.criteria||[]).map(c=>{
      const keys=c.evidence?.codes||[c.evidence?.code].filter(Boolean);
      return {...c,candidates:keys.length?select(r=>r.source.startsWith(c.evidence.kind==='diagnosis'?'Condition/':'Observation/') && r.label.some(v=>keys.some(k=>c.evidence.kind==='diagnosis'?lower(v).startsWith(lower(String(k))):v===String(k)))):null};
    });
    const observations=candidates.filter(r=>r.source.startsWith('Observation/'));
    const ratios=[];
    if(ratio) for(const n of observations.filter(r=>r.label.includes(ratio.numerator))){
      for(const d of observations.filter(r=>r.label.includes(ratio.denominator)&&r.specimen && r.specimen===n.specimen && r.date===n.date)){
        if(n.quantity?.unit && n.quantity.unit===d.quantity?.unit && Number.isFinite(n.quantity.value)&&d.quantity.value>0)
          ratios.push({percent:100*n.quantity.value/d.quantity.value,numerator:n,denominator:d});
      }
    }
    return {patient,clinicalDate,serviceDate,chartSource:'Patient/'+patient+'/$everything',inventory,need,policySource:policy?.source,criteria,
      searches:terms.map(term=>({term,...select(r=>r.label.some(v=>lower(v).includes(lower(term))))})),ratios,
      imaging:records.filter(r=>r.resourceType==='ImagingStudy').map(r=>({source:'ImagingStudy/'+r.id,date:r.started,description:r.description})),
      review:'Undated findings need date verification. Interpret images in PACS. Review notes and policy wording before deciding.'};
  }
}];


const _KEEP_MAP = {"insurance_evidence": "insurance_evidence"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
