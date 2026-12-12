import { cohort, mrns, ref } from './_cohort.mjs';
const codeList = { type: 'array', maxItems: 100, items: { type: 'string', minLength: 1 } };
function evidence(r) {
  return { source: ref(r), time: r.effectiveDateTime ?? r.effectivePeriod?.start ?? null,
    encounter: r.encounter?.reference ?? r.context?.reference ?? null, status: r.status,
    concept: r.code ?? r.medicationCodeableConcept ?? r.medicationReference,
    quantity: r.valueQuantity, components: r.component, missingReason: r.dataAbsentReason,
    dosage: r.dosage, request: r.request };
}
const _rawTools = [{
  name: 'crossapp_encounter_windows',
  description: 'Align selected observations and medication administrations to encounter start times. Returns source-linked evidence, elapsed hours, recorded encounter links, missing dates and search errors for protocol review.',
  inputSchema: { type: 'object', required: ['mrns','hours','encounterClass'], properties: { mrns, hours: {type:'number', exclusiveMinimum:0, maximum:168}, encounterClass:{type:'string'}, observationCodes: codeList, administrationCodes: codeList } },
  async run(args,h) {
    if (!Number.isFinite(args.hours) || args.hours <= 0 || args.hours > 168 || !args.encounterClass) throw Error('Supply encounterClass and a window of up to 168 hours');
    const selections = [['Observation',args.observationCodes],['MedicationAdministration',args.administrationCodes]].filter(([,codes]) => codes?.length);
    if (!selections.length) throw Error('Supply at least one observation or administration code');
    return cohort(args,h,async read => {
      const encounters = (await read('Encounter')).filter(e => e.class?.code === args.encounterClass);
      const events = (await Promise.all(selections.map(([type,codes]) => read(type,{code:codes.join(',')})))).flat().map(evidence);
      const windows = encounters.map(e => {
        const start = e.period?.start ?? null;
        const matches = [];
        for (const event of events) {
          const elapsedHours = (Date.parse(event.time) - Date.parse(start)) / 3600000;
          if (elapsedHours >= 0 && elapsedHours <= args.hours) matches.push({...event,elapsedHours});
        }
        return { encounter:ref(e), start, evidence:matches.sort((a,b) => a.elapsedHours-b.elapsedHours) };
      });
      return { windows, undated:events.filter(e => !Number.isFinite(Date.parse(e.time))) };
    });
  }
}];


const _KEEP_MAP = {"crossapp_encounter_windows": "crossapp_encounter_windows"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
