import { cohort, mrns, ref } from './_cohort.mjs';
const _rawTools = [{
  name: 'crossapp_diagnoses',
  description: 'Join documented Condition codings to encounter start dates across MRNs. Optional encounter year and literal code prefixes (dots ignored). Returns matching evidence, unresolved encounter dates and per-patient errors for review.',
  inputSchema: { type: 'object', required: ['mrns'], properties: { mrns, year: { type: 'integer' }, prefixes: { type: 'array', items: { type: 'string', minLength: 1 } } } },
  async run(args, h) {
    const normalize = s => s.replaceAll('.', '').toUpperCase();
    const prefixes = (args.prefixes || []).map(normalize);
    return cohort(args, h, async read => {
      const [conditions, encounters] = await Promise.all([read('Condition'), read('Encounter')]);
      const starts = new Map(encounters.map(e => [ref(e), e.period?.start]));
      const records = [], undated = [];
      for (const c of conditions) {
        const coding = (c.code?.coding || []).filter(k => !prefixes.length || prefixes.some(p => normalize(k.code || '').startsWith(p)));
        if (prefixes.length && !coding.length) continue;
        const encounter = c.encounter?.reference ?? null;
        const start = starts.get(encounter) ?? null;
        const row = { source: ref(c), encounter, start, coding, text: c.code?.text ?? null, verification: c.verificationStatus ?? null };
        if (args.year != null && !start) undated.push(row);
        else if (args.year == null || Number(start.slice(0, 4)) === args.year) records.push(row);
      }
      return { records, undated };
    });
  }
}];


const _KEEP_MAP = {"crossapp_diagnoses": "crossapp_diagnoses"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
