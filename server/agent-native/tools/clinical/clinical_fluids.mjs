import {chart,lab,label,schema,source,string,time,utc} from './_labs_helper.mjs'
export function closest(rows,at,hours){
  const distance=r=>Math.abs(Date.parse(time(r))-Date.parse(at))
  const eligible=rows.filter(r=>distance(r)<=hours*3600000)
  const best=Math.min(...eligible.map(distance))
  return eligible.filter(r=>distance(r)===best)
}
const named=(rows,name)=>rows.filter(r=>label(r.code)?.toLowerCase()===name.toLowerCase())
export function quantity(rows,units){
  if(rows.length!==1) return null
  const q=rows[0].valueQuantity
  return q && !q.comparator && Number.isFinite(q.value) && units.includes(q.unit||q.code) ? q.value : null
}
const _rawTools =[{name:'clinical_fluid_pairs',description:"Pair pleural protein/LDH and ascitic albumin with nearest serum draws within 24 h. Shows Light's thresholds, SAAG, ties, missing evidence and specimens.",inputSchema:schema({mrn:string},['mrn']),async run({mrn},h){
  const {labs}=await chart(mrn,h), pleural=[],ascites=[],groups=new Map()
  for(const r of labs.filter(r=>/pleural/i.test(label(r.code)))){
    const key=r.specimen?.reference||source(r)
    if(!groups.has(key)) groups.set(key,[])
    groups.get(key).push(r)
  }
  for(const rows of groups.values()){
    const dates=[...new Set(rows.map(time))], at=dates.length===1?dates[0]:null
    const inputs={fluidProtein:named(rows,'Total Protein, Pleural'),fluidLDH:named(rows,'Lactate Dehydrogenase, Pleural'),serumProtein:closest(named(labs,'Protein, Total'),at,24),serumLDH:closest(named(labs,'Lactate Dehydrogenase (LD)'),at,24)}
    const p=quantity(inputs.fluidProtein,['g/dL']),sp=quantity(inputs.serumProtein,['g/dL']),l=quantity(inputs.fluidLDH,['IU/L','U/L']),sl=quantity(inputs.serumLDH,['IU/L','U/L'])
    const ranges=inputs.serumLDH.length===1?inputs.serumLDH[0].referenceRange:null
    const hi=ranges?.length===1?ranges[0].high:null
    const upper=['IU/L','U/L'].includes(hi?.unit)&&hi.value>0?hi.value:null
    const proteinRatio=p!==null&&sp>0?p/sp:null,ldhRatio=l!==null&&sl>0?l/sl:null
    const missing=Object.entries({fluidProtein:p,serumProtein:sp>0?sp:null,fluidLDH:l,serumLDH:sl>0?sl:null,serumLDHUpper:upper}).filter(([,v])=>v===null).map(([k])=>k)
    const positive=proteinRatio>0.5||ldhRatio>0.6||(l!==null&&upper!==null&&l>2*upper/3)
    pleural.push({mrn,sample_time:utc(at),sampleSources:rows.map(source),proteinRatio,ldhRatio,upper,missing,classification:positive?'exudate':missing.length?'cannot-determine':'transudate',inputs:Object.fromEntries(Object.entries(inputs).map(([k,v])=>[k,v.map(lab)]))})
  }
  for(const r of named(labs,'Albumin, Ascites')){
    const serum=closest(named(labs,'Albumin'),time(r),24),s=quantity(serum,['g/dL']),a=quantity([r],['g/dL']),saag=s!==null&&a!==null?Number((s-a).toFixed(8)):null
    ascites.push({mrn,sample_time:utc(time(r)),fluid:lab(r),serum:serum.map(lab),saag_g_dL:saag,interpretation:saag===null?'cannot-determine':saag>=1.1?'supports portal hypertension':'below portal hypertension threshold',missing:[...(s===null?['unique numeric serum albumin in g/dL within 24 h']:[]),...(a===null?['numeric ascitic albumin in g/dL']:[])]})
  }
  return {pleural,ascites,rule:'Any positive Light criterion supports exudate. All three must be evaluable to report transudate. Equidistant draws are retained.'}
}}]


const _KEEP_MAP = {"clinical_fluid_pairs": "clinical_fluid_pairs"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
