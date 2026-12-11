# Your data

**The release ships with no data.** There are no patients, sample messages, images, logs or hospital layout in the repository, and nothing in the product makes any up. Every app opens on an empty hospital and says "No patients yet. Import data to begin."

You bring your own. Everything you load lands in `data/` (not in the repository) and the database.

| What | Where it goes | How |
| --- | --- | --- |
| Patients and their records (FHIR R4 JSON, Bundles, NDJSON) | the database | `npm run import -- --fhir <folder-or-file>` |
| Imaging (DICOM) | the object store and the database | `npm run import -- --dicom <folder> --patient <MRN>` or upload in PACS |
| ECG recordings (WFDB) | the database | `npm run import -- --ecg <folder> --patient <MRN>` |
| Whole-slide images | the object store and the database | `npm run import -- --slides <folder> --patient <MRN>` or upload in Pathology |
| Units, rooms and beds | `data/hospital.json` and the database | `npm run import -- --hospital --layout <file>` |

The importer refuses the first import from a new source name unless `--i-confirm-not-real-patient-data` is given.

## The import command

```
npm run import -- --fhir <folder-or-file> [--fhir <more>] [--assign-mrn] [--dry-run]
npm run import -- --dicom <folder-or-file> [--patient <MRN> | --create-patients] [--dry-run]
npm run import -- --ecg <folder> (--patient <MRN> | --create-patients) [--dry-run]
```

Flags shared by all three:

| Flag | Meaning |
|---|---|
| `--source "<name>"` | Name of the data set for the register. Without it, the folder name is used. |
| `--licence "<text>"` | Licence note recorded with the data set (free text, for example `CC BY 4.0`). |
| `--synthetic` | Tags every imported patient with the FHIR `HTEST` security label (`meta.security`). External CDS services are called only for patients tagged this way. |
| `--restricted` | Marks the register entry as under a data use agreement and tags every imported patient with the extension `urn:hospital-desktop:restricted-source`. Restricted wins over synthetic: a restricted patient is never sent to an external model, whatever other tags it carries. Both facts are recorded. |
| `--i-confirm-not-real-patient-data` | Required the first time a `--source` name is used. The register remembers confirmed sources. |
| `--dry-run` | Validates and reports; writes nothing and needs no confirmation. |

Neither `--synthetic` nor `--restricted` means neither tag. `--fhir` runs before `--dicom` and `--ecg` in the same command, so patients exist before their images are matched.

Exit codes: 0 success, 2 usage or guard failure (the message names the missing flag), 3 when any resource was quarantined or any file failed.

## (d) Whole-slide images

```
npm run import -- --slides <folder> (--patient <MRN> | --create-patients) [--dry-run] [--source "<name>" --licence "<text>"] [--synthetic] [--restricted]
```

JPEG-tiled pyramidal TIFF (`.svs`, `.tif`, `.tiff`) and DICOM whole-slide sets. Files are copied to `data/slides/<study>/` with a tile index; tiles are never decoded on the server. JPEG 2000 slides, stripped TIFFs and vendor formats (`.ndpi`, `.mrxs`) are refused and listed. A slide whose embedded metadata names a different patient id is reported and keeps the id on the study. Label and macro images are never served unless `SHOW_SLIDE_LABELS=true` and the patient is marked synthetic. For a demo without real slides: `node scripts/gen-slide.mjs --out data/slides/demo.tif`.

## The dataset register

`data/datasets.json` (gitignored) holds one entry per imported data set:

```
{ id, source, licence, kind: 'fhir' | 'dicom' | 'ecg', files, checksum, importedAt, synthetic, restricted, patients: [Patient ids touched] }
```

`files` is the file count and `checksum` is the sha256 of the sorted relative file list, so re-importing the same folder updates the entry (patients accumulate, `importedAt` moves) instead of adding another. `GET /api/datasets` returns the register; EHR > Administration > Datasets shows it read-only.

Set `DATASETS_FILE` to move the register (tests do).

## (a) Synthea

Synthea generates synthetic patients as FHIR R4 bundles. It needs Java 11 or newer. Run it outside the repository so its output never lands in `data/` by accident:

```
git clone https://github.com/synthetichealth/synthea.git
cd synthea
./run_synthea -p 50 --exporter.fhir.export=true --exporter.hospital.fhir.export=true --exporter.practitioner.fhir.export=true
```

Output lands in `output/fhir/`: one bundle per patient (`Family_Given_<uuid>.json`), plus `hospitalInformation<timestamp>.json` and `practitionerInformation<timestamp>.json`. The importer loads those two first, whatever order the folder lists them in, so the conditional references in patient bundles (`Practitioner?identifier=http://hl7.org/fhir/sid/us-npi|...`, `Organization?identifier=...`, `Location?identifier=...`) resolve to real ids. Where no match exists the display text is kept and the reference dropped; the resource is not quarantined for that.

Then, from this repository:

```
npm run import -- --fhir ../synthea/output/fhir --assign-mrn --dry-run
npm run import -- --fhir ../synthea/output/fhir --assign-mrn --synthetic --source Synthea --licence "Synthea output, Apache 2.0" --i-confirm-not-real-patient-data
```

What to expect:

- One transaction per file, a progress line every 10 files, and an idempotent rerun (unchanged resources are skipped by checksum; rerunning after an interruption picks up where it stopped).
- The report lists counts per resource type: seen, written, unchanged, unsupported, quarantined.
- `Claim`, `ExplanationOfBenefit` and `Provenance` are skipped (counted as unsupported), as is any type the store does not know (`SupplyDelivery`, `CareTeam` members and so on are either skipped or imported as they come).
- `--assign-mrn` adds a house MRN (`N` + six digits, from the same counter the EHR uses) as the first identifier of each Patient and keeps Synthea's UUID identifiers. Search by MRN, the chart banner and DICOM matching then work as for registered patients. Without `--assign-mrn` the Synthea MR identifier (a UUID) is shown as the MRN and later edits to the patient through the FHIR API are refused for the MRN format; use the flag.
- **Problems stay SNOMED CT coded.** Synthea codes conditions in SNOMED CT; nothing is mapped to ICD-10-CM and no code is invented. Rules that look for ICD-10-CM codes (the problem catalogue) will not match imported patients.
- Quarantined resources are written to `data/quarantine/` with the reason.

## (b) A public DICOM collection

Use a de-identified public collection whose licence allows this use. Generic steps:

1. Download the collection outside the repository (for example `../public-dicom/<collection>/`). Keep the licence text with it.
2. Only uncompressed transfer syntaxes load (implicit VR little endian, explicit VR little endian, explicit VR big endian). Compressed studies are reported as failed.
3. Decide the patient mapping. Public headers carry their own `PatientID` values, which match no MRN here, so pick one of:
   - `--create-patients`: one synthetic patient per distinct header `PatientID`, named "Imaging, Patient 001", "Imaging, Patient 002" and so on (numbered per import run), with birth date and sex from the header when present. The header value is kept as a secondary identifier on the patient, so a rerun reuses the same patients.
   - `--patient <MRN>`: every study in the folder is attached to that one registered patient.

```
npm run import -- --dicom ../public-dicom/<collection> --create-patients --dry-run
npm run import -- --dicom ../public-dicom/<collection> --create-patients --synthetic --source "<collection name>" --licence "<licence text>" --i-confirm-not-real-patient-data
```

The stored file keeps its original `PatientID`; the `ImagingStudy` links to the chosen patient and records the override in an extension (`urn:hospital-desktop:patient-override`) and in the log (`dicom.store` with `patientOverride` and `headerPatientId`). Without `--patient` or `--create-patients` the header `PatientID` must equal an existing MRN, so a study cannot land on the wrong patient by accident.

The PACS upload page has the same choice: "Attach to patient" defaults to "Match by Patient ID in the header"; choosing a patient sends `POST /dicom-web/studies?patient=<Patient id>`.

## (c) An open ECG set in WFDB format

WFDB records are a `.hea` header plus `.dat` signal files. **Only format 16** (16-bit little-endian two's complement, interleaved by signal) is read; records in formats 212, 80, 310 and others are refused with a per-record message naming the format found. Multi-segment records are refused too. Convert other formats with the WFDB tools (`rdsamp` / `wrsamp`, or the `wfdb` Python package's `wrsamp` with `fmt='16'`) before importing.

```
npm run import -- --ecg ../ecg/<set> --create-patients --dry-run
npm run import -- --ecg ../ecg/<set> --create-patients --synthetic --source "<set name>" --licence "<licence text>" --i-confirm-not-real-patient-data
```

WFDB headers carry no patient identity, so `--create-patients` makes one patient per record ("ECG, Patient 001", sex from a PhysioNet-style first comment line such as `# 69 M ...` when present) and `--patient <MRN>` attaches every record to one patient.

Each record becomes one `Observation`, which is the ECG contract the A.8 viewer reads:

- `status` final, `category` procedure, `code` LOINC `11524-6` "EKG study", `subject` the patient, `effectiveDateTime` from the header base time and date when present, else the import time.
- `component[]`: one per lead. `code.coding[0] = { system: 'urn:oid:2.16.840.1.113883.6.24', code: <MDC code>, display: <lead name> }` with I 131329, II 131330, III 131331, aVR 131332, aVL 131333, aVF 131334, V1 131335, V2 131336, V3 131337, V4 131338, V5 131339, V6 131340. Signal descriptions are matched case-insensitively; `MLII` counts as II. Signals that match no lead keep code `0` and the description as display.
- `valueSampledData`: `origin { value: 0, unit: 'mV' }`, `period` in milliseconds per sample, `factor` = 1 / gain so mV = value × factor, `lowerLimit` and `upperLimit` the smallest and largest stored value, `dimensions` 1, `data` space-separated integers. The header baseline (ADC zero) is subtracted from the integers so that 0 is 0 mV.
- `extension`: `{ url: 'urn:hospital-desktop:ecg-source', valueString: 'wfdb:<record name>' }`.
- At most 12 leads and 30 seconds per lead; longer records are truncated and the report says so.

Observations get a deterministic id from the patient and record name, so a rerun is unchanged.

## What else the register is for

Patients from a source marked restricted are never sent to an external CDS service, whatever the settings say. The tags written here (`HTEST` and `urn:hospital-desktop:restricted-source`) are what those later checks read.

## Date-shifted sources and age

Some sources move every date far into the future. Import them with `--restricted`. Age is then worked out as of the patient's latest encounter, and shown with the year, for example `62 y (as of 2180)`. If a patient has no encounter, put the source's anchor year on the Patient as the extension `urn:hospital-desktop:anchor-year` (`valueInteger`). A patient whose birth date is after today is treated the same way even without `--restricted`.

Nothing is imported at startup. A `data/seed.json` file is no longer read; use `npm run import`.
