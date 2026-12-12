export const string = {type:'string', minLength:1};
export function schema(properties, required=Object.keys(properties)) {
  return {type:'object', properties, required, additionalProperties:false};
}
export function day(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      new Date(value+'T12:00:00Z').toJSON()?.slice(0,10)!==value) throw Error('Use a valid YYYY-MM-DD date');
  return value;
}
export function practice(h, side='hospital') {
  const allowed=side==='payer' ? ['administrator','payer-medical-director'] :
    ['administrator','billing','coder','scheduler','physician','nurse','pharmacist','radiologist','pathologist','technologist','labtech','bedmanager'];
  if(!allowed.includes(h.role)) throw Error('This tool requires a '+side+' staff role');
  if (!h.branch || h.branch==='main') throw Error('Open the MCP endpoint with your practice branch.');
}
export async function patientId(identifier,h) {
  const result=await h.fhir('Patient?identifier='+encodeURIComponent(identifier)+'&_count=2');
  if(result.total!==1 || !result.entry?.[0]?.resource?.id) throw Error('Expected one patient matching the supplied MRN');
  return result.entry[0].resource.id;
}
