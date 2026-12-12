import {practice,schema,string,patientId} from './_common.mjs';
const _rawTools =[{
  name:'insurance_receipt',description:'Verify a submitted authorization against the intended patient and expected result IDs. Distinguishes the hospital attachment list from an insurer decision.',
  inputSchema:schema({mrn:string,authId:string,expectedObservationIds:{type:'array',items:string}},['mrn','authId','expectedObservationIds']),
  async run({mrn,authId,expectedObservationIds},h){
    practice(h);
    if(!/^[A-Za-z0-9-]+$/.test(authId)||!Array.isArray(expectedObservationIds)) throw Error('Supply a tracking ID and expected observation IDs');
    const patient=await patientId(mrn,h);
    const source='/api/ins/auth/'+authId;
    const a=await h.api(source);
    if(a.patient!==patient) throw Error('Authorization does not match this patient');
    const sent=a.sent?.values;
    return {source,authId,patient,status:a.status,submittedAt:a.submittedAt,services:a.services,serviceDate:a.serviceDate,
      attachmentsDocumented:Array.isArray(sent),results:[...new Set(expectedObservationIds)].map(id=>({source:'Observation/'+id,listedByHospital:Array.isArray(sent)?sent.includes(id):null})),
      outstanding:a.infoNeeded??null,messages:(a.messages||[]).map(m=>({id:m.id,source:'InsMessage/'+m.id,from:m.from,to:m.to,type:m.type,at:m.at,summary:m.summary})),
      review:'A hospital attachment listing alone does not establish receipt or approval by the insurer.'};
  }
}];


const _KEEP_MAP = {"insurance_receipt": "insurance_receipt"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
