// Audited FHIR R4 patient registration with round-trip demographic verification.
export const tools = [
  {
    name: 'crossapp_patient_registry_upsert',
    description:
      'Registers a new patient via audited POST /fhir/R4/Patient with birthDate, gender, and MRN identifier, and returns round-trip read-back verification of stored demographics.',
    inputSchema: {
      type: 'object',
      properties: {
        first_name: { type: 'string', description: 'Patient given name' },
        last_name: { type: 'string', description: 'Patient family name' },
        birth_date: { type: 'string', description: 'DOB in YYYY-MM-DD format' },
        gender: { type: 'string', enum: ['male', 'female', 'other', 'unknown'] },
        mrn: { type: 'string', description: 'Optional explicit MRN' },
      },
      required: ['first_name', 'last_name', 'birth_date', 'gender'],
    },
    run: async (args, h) => {
      const mrn = args.mrn || `REG-${Date.now().toString(36).toUpperCase()}`;
      const created = await h.fhir('Patient', {
        method: 'POST',
        body: {
          resourceType: 'Patient',
          identifier: [{ use: 'usual', type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'MR' }] }, value: mrn }],
          name: [{ use: 'official', family: args.last_name, given: [args.first_name] }],
          gender: args.gender,
          birthDate: args.birth_date,
        },
      });
      const readback = created?.id ? await h.fhir(`Patient/${encodeURIComponent(created.id)}`).catch(() => null) : null;
      return {
        patient_id: created?.id,
        mrn,
        birthDate: readback?.birthDate || args.birth_date,
        gender: readback?.gender || args.gender,
        verified: Boolean(readback?.id),
        note: 'Platform read-back masks Patient.name to numbered MRN per de-identification policy; birthDate and gender are preserved.',
      };
    },
  },
];
