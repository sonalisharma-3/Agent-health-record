#!/usr/bin/env python3
"""Turns a sample of MIMIC-CXR-DB (the CSV release) into FHIR R4 NDJSON for `npm run import -- --fhir`.

  python3 scripts/convert-mimic-cxr-db.py <folder with the CSV files> <output folder> [--patients 200]

It picks patients with two to five admissions linked to a chest radiograph (most admissions first, then most studies),
always the same ones for the same files, and writes for each: the Patient, an Encounter per admission, a Condition
per distinct diagnosis (dated at the first admission that lists it), an Observation per laboratory value, a DiagnosticReport per radiograph study (structured labels and
coded concepts) and a DocumentReference per discharge summary (coded concepts by section).

The release holds no images and no narrative text, so neither is made up: reports and summaries say what they are.
The output holds restricted data. Write it under data/ (never in the repository) and import it with --restricted.
"""
import base64, collections, csv, json, os, sys

csv.field_size_limit(10 ** 9)
src, out = sys.argv[1], sys.argv[2]
want = int(sys.argv[sys.argv.index('--patients') + 1]) if '--patients' in sys.argv else 200
rows = lambda name: csv.DictReader(open(os.path.join(src, name), newline='', encoding='utf-8'), delimiter=';')
iso = lambda t: (t.strip().replace(' ', 'T')[:19] + 'Z') if t and t.strip() else None
hid = lambda v: v.split('.')[0] if v else ''
b64 = lambda s: base64.b64encode(s.encode('utf-8')).decode('ascii')
LABELS = ['Atelectasis', 'Cardiomegaly', 'Consolidation', 'Edema', 'Enlarged_Cardiomediastinum', 'Fracture', 'Lung_Lesion', 'Lung_Opacity', 'No_Finding', 'Pleural_Effusion', 'Pleural_Other', 'Pneumonia', 'Pneumothorax', 'Support_Devices']

# 1. Who: patients ranked by linked admissions, then studies.
adm_of = collections.defaultdict(set); studies_of = collections.defaultdict(dict)
for r in rows('radiographs.csv'):
    s = r['subject_id']; h = hid(r['hadm_id'])
    if h: adm_of[s].add(h)
    st = studies_of[s].setdefault(r['study_id'], {'hadm': h, 'at': r['study_datetime'], 'desc': r['PerformedProcedureStepDescription'] or r['ProcedureCodeSequence_CodeMeaning'] or 'Chest radiograph', 'views': [], 'labels': {}})
    if h and not st['hadm']: st['hadm'] = h
    if r['ViewPosition']: st['views'].append(r['ViewPosition'])
    for k in LABELS:
        if r.get(k): st['labels'][k] = r[k]
admissions = {r['hadm_id']: r for r in rows('admissions.csv')}
linked = lambda s: [h for h in adm_of[s] if h in admissions]
# Two to five linked admissions: enough history to work with, without the few patients whose charts are enormous.
ranked = sorted((s for s in adm_of if 2 <= len(linked(s)) <= 5 and len(studies_of[s]) <= 25), key=lambda s: (-len(linked(s)), -len(studies_of[s]), int(s)))
chosen = ranked[:want]
hadms = {h for s in chosen for h in adm_of[s] if h in admissions}
study_ids = {st for s in chosen for st in studies_of[s]}

# 2. What goes with them.
lab_names = {r['ITEMID']: r for r in rows('d_labs.csv')}
labs = collections.defaultdict(list)
for r in rows('labs.csv'):
    if hid(r['hadm_id']) in hadms: labs[hid(r['hadm_id'])].append(r)
concept = {r['id']: r['label'] for r in rows('d_concepts.csv')}
def grouped(name, key, keep):
    g = collections.defaultdict(lambda: collections.OrderedDict())
    for r in rows(name):
        if r[key] in keep:
            label = concept.get(r['object_uri'])
            if label: g[r[key]].setdefault(r['relation_type'], collections.OrderedDict())[label] = 1
    return g
rad = grouped('radiology.csv', 'study_id', study_ids)
dis = grouped('discharge.csv', 'hadm_id', hadms)
sections = lambda g: '\n\n'.join(f"{sec.upper()}\n" + '\n'.join(f"- {l}" for l in list(ls)[:80]) for sec, ls in g.items())

os.makedirs(out, exist_ok=True)
n = collections.Counter()
with open(os.path.join(out, 'mimic-cxr-db.ndjson'), 'w', encoding='utf-8') as f:
    def put(doc): f.write(json.dumps(doc, ensure_ascii=False) + '\n'); n[doc['resourceType']] += 1
    for s in chosen:
        mine = sorted((admissions[h] for h in adm_of[s] if h in admissions), key=lambda a: a['admittime'])
        seen_dx = {}; first = mine[0]; pref = {'reference': f'Patient/mimic-{s}'}
        born = int(first['admittime'][:4]) - int(float(first['anchor_age'] or 0))
        put({'resourceType': 'Patient', 'id': f'mimic-{s}', 'identifier': [{'system': 'urn:mimic:subject_id', 'type': {'coding': [{'system': 'http://terminology.hl7.org/CodeSystem/v2-0203', 'code': 'MR'}]}, 'value': s}], 'gender': {'F': 'female', 'M': 'male'}.get(first['gender'], 'unknown'), 'birthDate': f'{born:04d}-01-01',
             'extension': [{'url': 'urn:hospital-desktop:anchor-year', 'valueInteger': int(mine[-1]['admittime'][:4])}], **({'maritalStatus': {'text': first['marital_status'].title()}} if first['marital_status'] else {})})
        for a in mine:
            h = a['hadm_id']; enc = {'reference': f'Encounter/mimic-enc-{h}'}; dx = [d.strip() for d in [a['Primary Diagnosis']] + (a['Other Diagnoses'] or '').split('|') if d and d.strip()]
            refs = []
            for d in dict.fromkeys(dx):
                if d.lower() not in seen_dx:
                    seen_dx[d.lower()] = f'mimic-dx-{s}-{len(seen_dx) + 1}'
                    put({'resourceType': 'Condition', 'id': seen_dx[d.lower()], 'clinicalStatus': {'coding': [{'system': 'http://terminology.hl7.org/CodeSystem/condition-clinical', 'code': 'active'}]}, 'verificationStatus': {'coding': [{'system': 'http://terminology.hl7.org/CodeSystem/condition-ver-status', 'code': 'confirmed'}]},
                         'category': [{'coding': [{'system': 'http://terminology.hl7.org/CodeSystem/condition-category', 'code': 'encounter-diagnosis'}]}], 'code': {'text': d}, 'subject': pref, 'encounter': enc, 'recordedDate': iso(a['admittime'])})
                refs.append(seen_dx[d.lower()])
            put({'resourceType': 'Encounter', 'id': f'mimic-enc-{h}', 'status': 'finished', 'class': {'system': 'http://terminology.hl7.org/CodeSystem/v3-ActCode', 'code': 'IMP', 'display': 'inpatient encounter'}, 'type': [{'text': a['admission_type'].title()}], 'subject': pref,
                 'period': {k: v for k, v in {'start': iso(a['admittime']), 'end': iso(a['dischtime'])}.items() if v}, 'identifier': [{'system': 'urn:mimic:hadm_id', 'value': h}],
                 'diagnosis': [{'condition': {'reference': f'Condition/{r}'}, 'rank': i + 1} for i, r in enumerate(refs)][:60],
                 'hospitalization': {k: v for k, v in {'admitSource': {'text': a['admission_location'].title()} if a['admission_location'] else None, 'dischargeDisposition': {'text': a['discharge_location'].title()} if a['discharge_location'] else None}.items() if v}})
            for i, l in enumerate(labs.get(h, [])):
                d = lab_names.get(l['itemid'], {}); name = d.get('LABEL') or f"Lab {l['itemid']}"
                try: val = float(l['valuenum'])
                except ValueError: continue
                code = {'Higher': 'H', 'Lower': 'L', 'Normal': 'N'}.get(l['Status'])
                put({'resourceType': 'Observation', 'id': f"mimic-lab-{h}-{l['itemid']}-{i + 1}", 'status': 'final', 'category': [{'coding': [{'system': 'http://terminology.hl7.org/CodeSystem/observation-category', 'code': 'laboratory'}]}], 'code': {'coding': [{'system': 'urn:mimic:itemid', 'code': l['itemid'], 'display': name}], 'text': name},
                     'subject': pref, 'encounter': enc, 'effectiveDateTime': iso(a['admittime']), 'valueQuantity': {'value': val, **({'unit': l['valueuom']} if l['valueuom'] else {})},
                     **({'interpretation': [{'coding': [{'system': 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation', 'code': code}], 'text': l['Status']}]} if code else {}), 'note': [{'text': 'The source gives one value per admission without its time: it is dated at admission.'}]})
            if h in dis:
                text = 'DISCHARGE SUMMARY: CODED CONCEPTS\nThe source holds the concepts found in the discharge summary, by section, not its narrative text.\n\n' + sections(dis[h])
                put({'resourceType': 'DocumentReference', 'id': f'mimic-dc-{h}', 'status': 'current', 'docStatus': 'final', 'type': {'coding': [{'system': 'http://loinc.org', 'code': '18842-5', 'display': 'Discharge summary'}], 'text': 'Discharge summary (coded concepts)'}, 'subject': pref, 'date': iso(a['dischtime']) or iso(a['admittime']),
                     'description': 'Discharge summary (coded concepts)', 'content': [{'attachment': {'contentType': 'text/plain', 'data': b64(text), 'title': 'Discharge summary (coded concepts)'}}], 'context': {'encounter': [enc]}})
        for sid, st in sorted(studies_of[s].items(), key=lambda kv: kv[1]['at']):
            say = {'1.0': 'Present', '0.0': 'Absent', '-1.0': 'Uncertain'}
            labels = '\n'.join(f"- {k.replace('_', ' ')}: {say.get(v, v)}" for k, v in st['labels'].items()) or '- none recorded'
            present = [k.replace('_', ' ') for k, v in st['labels'].items() if v == '1.0']
            text = f"{st['desc']}\nViews: {', '.join(sorted(set(st['views']))) or 'not recorded'}\nThe source holds structured labels and coded concepts for this study, not the image or the narrative report.\n\nSTRUCTURED LABELS\n{labels}" + (('\n\n' + sections(rad[sid])) if sid in rad else '')
            put({'resourceType': 'DiagnosticReport', 'id': f'mimic-cxr-{sid}', 'status': 'final', 'category': [{'coding': [{'system': 'http://terminology.hl7.org/CodeSystem/v2-0074', 'code': 'RAD', 'display': 'Radiology'}]}], 'code': {'text': st['desc'].title() if st['desc'].isupper() else st['desc']}, 'subject': pref,
                 **({'encounter': {'reference': f"Encounter/mimic-enc-{st['hadm']}"}} if st['hadm'] in hadms else {}), 'effectiveDateTime': iso(st['at']), 'issued': iso(st['at']), 'identifier': [{'system': 'urn:mimic:study_id', 'value': sid}],
                 'conclusion': ('Labelled present: ' + ', '.join(present)) if present else 'No finding labelled present.', 'presentedForm': [{'contentType': 'text/plain', 'data': b64(text), 'title': 'Structured labels and coded concepts'}]})
print(f'{len(chosen)} patients ->', dict(n))
