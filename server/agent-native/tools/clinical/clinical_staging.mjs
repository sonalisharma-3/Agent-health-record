import {chart,label,lab,source,time,string,schema} from './_labs_helper.mjs'
import {quantity,closest} from './_fluids_helper.mjs'
import {administrations} from './_mar_helper.mjs'
const named=(rows,n)=>rows.filter(r=>label(r.code)===n)
const ms=r=>Date.parse(time(r))
const last=rows=>rows.filter(r=>ms(r)===Math.max(...rows.map(ms).filter(Number.isFinite)))
const fail=(reason,inputs)=>({status:'cannot-determine',reason,inputs})
function renal({patient,labs}){
  const acr=last(named(labs,'Albumin/Creatinine, Urine'))
  const cr=acr.length===1?closest(named(labs,'Creatinine'),time(acr[0]),48):[]
  const inputs={patient:source(patient),birthDate:patient.birthDate,sex:patient.gender,acr:acr.map(lab),creatinine:cr.map(lab)}
  const a=quantity(acr,['mg/g']),v=quantity(cr,['mg/dL'])
  if(!(v>0)||a===null||a<0||!/^\d{4}-\d\d-\d\d$/.test(patient.birthDate)||!['male','female'].includes(patient.gender)) return fail('Requires unique quantitative ACR and creatinine, birth date and sex',inputs)
  const date=time(cr[0]).slice(0,10),age=Number(date.slice(0,4))-Number(patient.birthDate.slice(0,4))-Number(date.slice(5)<patient.birthDate.slice(5))
  if(age<18) return fail('Adult equation requires age >=18',inputs)
  const female=patient.gender==='female',ratio=v/(female?0.7:0.9)
  const egfr=142*Math.min(ratio,1)**(female?-0.241:-0.302)*Math.max(ratio,1)**-1.2*0.9938**age*(female?1.012:1)
  return {inputs,age,equation:'2021 race-free CKD-EPI creatinine',egfr,unit:'mL/min/1.73 m2',G:egfr>=90?'G1':egfr>=60?'G2':egfr>=45?'G3a':egfr>=30?'G3b':egfr>=15?'G4':'G5',A:a<30?'A1':a<=300?'A2':'A3',scope:'Single indexed pair; chronicity requires independent evidence.'}
}
async function acute({rows,labs},h,encounter){
  let anchor=null
  if(!encounter){
    anchor=(await administrations(rows,h)).find(e=>e.names.some(n=>/vancomycin/i.test(n)) && (e.dose?.value??1)>0 && /^(iv\b|intravenous)/i.test(e.recordedRoute||e.orderedRoutes.join(',')))
    encounter=anchor?.encounter
  }
  const e=rows.find(r=>r.resourceType==='Encounter'&&(source(r)===encounter||r.id===encounter))
  if(!e?.period?.start||!e.period.end) return fail('Encounter with documented bounds required',{anchor,encounter})
  const start=Date.parse(e.period.start),end=Date.parse(e.period.end),day=86400000
  const cr=named(labs,'Creatinine').filter(r=>quantity([r],['mg/dL'])>0)
  const base=cr.filter(r=>ms(r)>=start-7*day&&ms(r)<=start+day)
  const during=cr.filter(r=>ms(r)>=start&&ms(r)<=end).sort((a,b)=>ms(a)-ms(b))
  const val=r=>r.valueQuantity.value
  const baseline=Math.min(...base.map(val)),peak=Math.max(...during.map(val))
  const inputs={anchor,encounter:source(e),period:e.period,baselineSources:base.filter(r=>val(r)===baseline).map(lab),peakSources:during.filter(r=>val(r)===peak).map(lab)}
  if(!base.length||!during.length) return fail('Missing eligible quantitative creatinine',inputs)
  const stage=r=>val(r)>=4||val(r)>=3*baseline?3:val(r)>=2*baseline?2:val(r)>=1.5*baseline||val(r)+1e-10>=baseline+0.3?1:0
  const highest=Math.max(...during.map(stage))
  return {inputs,baseline,peak,unit:'mg/dL',highest,firstMet:highest?lab(during.find(r=>stage(r)===highest)):null,rule:'Creatinine-only encounter rule. Minimum baseline from start minus 7 days through start plus 24 h. In-encounter measurements selected by time.'}
}
function liver({rows,labs},encounter){
  const visits=rows.filter(r=>r.resourceType==='Encounter')
  const hospital=visits.filter(r=>r.identifier?.some(i=>i.system?.endsWith('/encounter-hosp')))
  const candidates=encounter?visits.filter(r=>[r.id,source(r)].includes(encounter)):hospital.length?hospital:visits.filter(r=>['ACUTE','IMP'].includes(r.class?.code))
  const e=candidates.sort((a,b)=>Date.parse(b.period.start)-Date.parse(a.period.start))[0]
  if(!e) return fail('No eligible inpatient encounter',{encounter})
  const subset=labs.filter(r=>r.encounter?.reference===source(e)||(!r.encounter&&ms(r)>=Date.parse(e.period.start)&&ms(r)<=Date.parse(e.period.end)))
  const inputs={encounter:source(e),period:e.period},scores={}
  for(const [n,key,units] of [['Bilirubin, Total','bilirubin',['mg/dL']],['Albumin','albumin',['g/dL']],['INR(PT)','inr',[undefined,'1']]]){
    const rr=last(named(subset,n)),v=quantity(rr,units)
    inputs[key]=rr.map(lab)
    scores[key]=v===null?null:key==='albumin'?v>3.5?1:v>=2.8?2:3:key==='inr'?v<1.7?1:v<=2.3?2:3:v<2?1:v<=3?2:3
  }
  for(const [key,re] of [['ascites',/^(R18.*|K7031|78959)$/],['encephalopathy',/^(K7290|K7682|5722)$/]]){
    inputs[key]=rows.filter(r=>r.resourceType==='Condition' && r.verificationStatus?.coding?.every(c=>!['refuted','entered-in-error'].includes(c.code))!==false && r.code?.coding?.some(c=>re.test(c.code?.replaceAll('.','').toUpperCase()))).map(r=>({source:source(r),code:r.code}))
    scores[key]=inputs[key].length?2:1
  }
  if(Object.values(scores).includes(null)) return fail('Missing or ambiguous final lab',{...inputs,scores})
  const total=Object.values(scores).reduce((a,b)=>a+b,0)
  return {inputs,scores,total,class:total<=6?'A':total<=9?'B':'C',rule:'Diagnosis-code proxies only: one point for no matching documented code, two for a match.'}
}
const _rawTools =[{name:'clinical_stage_review',description:'Review CKD-EPI 2021 G/A, encounter creatinine AKI, or code-proxy Child-Pugh with selected inputs and rule. Optional encounter overrides default for AKI/liver.',inputSchema:schema({mrn:string,measure:{enum:['ckd','aki','child_pugh']},encounter:string},['mrn','measure']),async run({mrn,measure,encounter},h){
  const c=await chart(mrn,h)
  if(measure==='ckd') return renal(c)
  if(measure==='aki') return acute(c,h,encounter)
  if(measure==='child_pugh') return liver(c,encounter)
  throw Error('Unknown measure')
}}]


const _KEEP_MAP = {"clinical_stage_review": "clinical_stage_review"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
