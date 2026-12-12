export const string = {type:'string'}
export const schema = (properties, required) => ({type:'object', properties, required, additionalProperties:false})
export const source = r => r.resourceType+'/'+r.id
export const label = c => c?.text || c?.coding?.[0]?.display || c?.coding?.[0]?.code || null
export const time = r => r.effectiveDateTime || r.effectivePeriod?.start
export const utc = t => (Number.isFinite(t) || Number.isFinite(Date.parse(t))) ? new Date(t).toISOString() : null
export function instant(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d/.test(s)) throw Error('Supply a date and time; unqualified chart times use UTC')
  const d = Date.parse(s.replace(' ','T') + (/(Z|[+-]\d\d:\d\d)$/i.test(s) ? '' : 'Z'))
  if (!Number.isFinite(d)) throw Error('Invalid time')
  return d
}
export async function chart(mrn,h) {
  if (!['nurse','physician'].includes(h.role)) throw Error('Clinical chart tools require nurse or physician role')
  if (!mrn || typeof mrn !== 'string') throw Error('MRN required')
  const b=await h.fhir('Patient?identifier='+encodeURIComponent('urn:hospital-desktop:mrn|'+mrn))
  if (b.total!==1) throw Error('No unique visible patient for MRN')
  const patient=b.entry[0].resource
  const all=await h.fhir(source(patient)+'/$everything')
  const rows=all.entry.map(e=>e.resource)
  return {patient,rows,labs:rows.filter(r=>r.resourceType==='Observation' && !['cancelled','entered-in-error'].includes(r.status) && r.category?.some(c=>c.coding?.some(k=>k.code==='laboratory')))}
}
export function lab(r) {
  const q=r.valueQuantity, ranges=r.referenceRange || [], [range]=ranges
  const unit=q?.unit || q?.code || null
  const comparable = ranges.length===1 && Number.isFinite(q?.value) && !q.comparator && !range.appliesTo?.length && !range.age && [range.low,range.high].every(b=>!b || (b.unit||b.code)===unit)
  let flag=null
  if(comparable){
    if(q.value<range.low?.value) flag='low'
    else if(q.value>range.high?.value) flag='high'
    else if(Number.isFinite(range.low?.value)&&Number.isFinite(range.high?.value)) flag='normal'
  }
  return {source:source(r),coding:r.code?.coding,name:label(r.code),time:utc(time(r)),issued:utc(r.issued),status:r.status,value:q?.value??r.valueString??null,comparator:q?.comparator??null,unit,flag,ranges,specimen:r.specimen?.reference??null,encounter:r.encounter?.reference??null}
}
export const tools=[{name: 'clinical_lab_lookup',description:'Look up an exact analyte at a chart minute, or the first result strictly after or last before an anchor. Returns tied rows, units, reference ranges and both UTC clocks.',inputSchema:schema({mrn:string,analyte:string,specimenType:string,at:string,relation:{enum:['at','after','before']},clock:{enum:['effective','issued']}},['mrn','analyte','at']),async run({mrn,analyte,specimenType,at,relation='at',clock='effective'},h){
  const target=instant(at), {labs,rows}=await chart(mrn,h)
  if(!['at','before','after'].includes(relation)||!['effective','issued'].includes(clock)) throw Error('Invalid selector')
  const key=r=>Date.parse(clock==='issued'?r.issued:time(r))
  const types=new Map(rows.filter(r=>r.resourceType==='Specimen').map(r=>[source(r),label(r.type)]))
  const specimen=r=>types.get(r.specimen?.reference)??null
  const matching=labs.filter(r=>label(r.code)?.toLowerCase()===analyte.toLowerCase())
  const named=matching.filter(r=>!specimenType||specimen(r)?.toLowerCase()===specimenType.toLowerCase())
  let hits=named.filter(r=>relation==='at'?Math.floor(key(r)/60000)===Math.floor(target/60000):relation==='before'?key(r)<target:key(r)>target)
  if(relation!=='at' && hits.length){const closest=Math.min(...hits.map(r=>Math.abs(key(r)-target)));hits=hits.filter(r=>Math.abs(key(r)-target)===closest)}
  return {mrn,clock,relation,anchor:utc(target),specimenTypes:[...new Set(matching.map(specimen))],results:hits.map(r=>({...lab(r),specimenType:specimen(r)})),missingTime:named.filter(r=>!Number.isFinite(key(r))).map(source),status:hits.length?'matched':'no documented match'}
}}]
