export const mrns = { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 100, uniqueItems: true };
export const ref = r => r.resourceType + '/' + r.id;

export async function search(h, type, params) {
  const query = type + '?' + new URLSearchParams({ ...params, _count: '2000' });
  const bundle = await h.fhir(query);
  if (bundle.resourceType !== 'Bundle') throw Error('Expected search bundle for ' + type);
  const rows = (bundle.entry || []).map(e => e.resource);
  if (rows.length !== bundle.total) throw Error(type + ' search incomplete (' + rows.length + '/' + bundle.total + ')');
  return rows;
}

export async function cohort(args, h, evaluate) {
  if (!Array.isArray(args.mrns) || !args.mrns.length || args.mrns.length > 100 ||
      args.mrns.some(m => typeof m !== 'string' || !m.trim())) throw Error('Supply 1–100 MRNs');
  const patients = [];
  for (const mrn of new Set(args.mrns)) {
    try {
      const matches = await search(h, 'Patient', { identifier: mrn });
      if (matches.length !== 1) throw Error('Identifier matched ' + matches.length + ' visible patients');
      const p = matches[0];
      const read = (type, params = {}) => search(h, type, { ...params, patient: p.id });
      patients.push({ mrn, patient: ref(p), ...await evaluate(read) });
    } catch (e) { patients.push({ mrn, error: e.message }); }
  }
  return { branch: h.branch, patients };
}
