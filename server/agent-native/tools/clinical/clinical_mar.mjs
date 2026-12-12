import {chart,instant,label,schema,source,string,time,utc} from './_labs_helper.mjs'
export async function administrations(rows,h,{start=-Infinity,end=Infinity}={}){
  const mar=rows.filter(r=>r.resourceType==='MedicationAdministration' && r.status==='completed' && Date.parse(time(r))>=start && Date.parse(time(r))<end)
  const byRef=new Map(rows.map(r=>[source(r),r]))
  const order=r=>byRef.get(r.request?.reference)
  const refs=[...new Set(mar.flatMap(r=>[r.medicationReference?.reference,order(r)?.medicationReference?.reference]).filter(ref=>/^Medication\/[\w.-]+$/.test(ref)&&!byRef.has(ref)))]
  for(let i=0;i<refs.length;i+=80){
    const ids=refs.slice(i,i+80).map(x=>x.split('/')[1])
    const b=await h.fhir('Medication?_count=80&_id='+encodeURIComponent(ids.join(',')))
    for(const e of b.entry||[]) byRef.set(source(e.resource),e.resource)
  }
  return mar.map(r=>{
    const req=order(r), med=byRef.get(r.medicationReference?.reference||req?.medicationReference?.reference)
    const names=[...new Set([label(r.medicationCodeableConcept),r.medicationReference?.display,label(req?.medicationCodeableConcept),med?.identifier?.find(x=>x.system?.endsWith('/mimic-medication-name'))?.value,...((med?.identifier||[]).filter(x=>x.system?.endsWith('/medication-mix')).map(x=>x.value)),label(med?.code)].filter(Boolean))]
    const recordedRoute=label(r.dosage?.route),orderedRoutes=[...new Set((req?.dosageInstruction||[]).map(d=>label(d.route)).filter(Boolean))]
    return {source:source(r),time:utc(time(r)),names,method:label(r.dosage?.method),dose:r.dosage?.dose??null,recordedRoute,orderedRoutes,order:req?source(req):null,medication:med?source(med):null,encounter:r.context?.reference||r.encounter?.reference||null}
  }).sort((a,b)=>a.time.localeCompare(b.time))
}
const _rawTools =[{name:'clinical_mar_window',description:'Review completed administrations in a half-open UTC window with dose, method, actual and ordered route, and linked order and drug identities. Optional case-insensitive literal search terms.',inputSchema:schema({mrn:string,start:string,end:string,terms:{type:'array',items:string}},['mrn','start','end']),async run({mrn,start,end,terms=[]},h){
  const lo=instant(start),hi=instant(end)
  if(!(lo<hi)) throw Error('Start must precede end')
  const {rows}=await chart(mrn,h),all=await administrations(rows,h,{start:lo,end:hi})
  const events=all.filter(r=>!terms.length||terms.some(t=>r.names.some(n=>n.toLowerCase().includes(t.toLowerCase()))))
  return {mrn,start:utc(lo),endExclusive:utc(hi),completedInWindow:all.length,events,firstMatchingTime:events[0]?.time??null,scope:'Completed MAR starts. Ordered routes are separate evidence. Review overlapping entries, method and route before summing exposure.'}
}}]


const _KEEP_MAP = {"clinical_mar_window": "clinical_mar_window"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
