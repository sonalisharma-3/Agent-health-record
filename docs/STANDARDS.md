# Standards compatibility

**works** means implemented and proved by the named test. **partly** and **planned** rows say exactly what is missing and why.
All samples are synthetic and nameless, generated at run time. FHIR output was checked with the official HL7 FHIR Validator
(validator_cli 7.0.6, run locally as a dev tool and not committed), against the HL7 terminology server unless noted.

| Area | Standard | Version | Status | Proving test / what is missing |
|---|---|---|---|---|
| FHIR | FHIR R4 REST (read, search, create, update, history, transaction, Provenance) | 4.0.1 | works | tests/fhir-api.mjs |
| FHIR | FHIR R5 endpoint at /fhir/R5 (converted to and from R4) | 5.0.0 | works | tests/interop-fhir.mjs (R4→R5→R4 round trip); validator 0 errors on the R5 CapabilityStatement |
| FHIR | CapabilityStatement, R4 and R5, with narrative | 4.0.1 / 5.0.0 | works | validator: 0 errors, 0 warnings for both |
| FHIR | US Core / USCDI | 6.1 / v3 | partly | the core resources and searches exist, but no profile-by-profile conformance run: that needs ONC Inferno (Docker) |
| FHIR | IPS Patient/$summary | 1.1.0 | works | tests/interop-fhir.mjs; validator against Bundle-uv-ips: 0 errors, 0 warnings |
| FHIR | Bulk Data $export (system, Group, Patient) | 2.0 | works | tests/interop-fhir.mjs |
| FHIR | Subscriptions, R5 topics and R4 backport | 5.0 / 1.1 | works | tests/interop-fhir.mjs (rest-hook pushes go to localhost only) |
| FHIR | Terminology $lookup, $expand, $translate, $validate-code | 4.0.1 | works | tests/interop-fhir.mjs |
| Codes | LOINC, RxNorm, NDC, ICD-10-CM/PCS, HCPCS, CVX, NUCC, UCUM | current | works | loaded from the official release files; tests/insurance.mjs, tests/interop-fhir.mjs |
| Codes | SNOMED CT (RF2), CPT | licensed | partly | the importer reads RF2 and CPT files but none are bundled: both need a licence (see below) |
| Apps | SMART App Launch: EHR launch, standalone, Backend Services | 2.2 | works | tests/interop-fhir.mjs |
| Apps | UDAP: discovery, dynamic registration, certificate trust, B2B with hl7-b2b | 1.0 | works | tests/udap.mjs (local test CA made with openssl at run time) |
| Apps | CDS Hooks host and client | 2.0 | works | tests/cds-hooks.mjs |
| Quality | CQL, QI-Core, DEQM | 1.5 / 6 / 5 | partly | CQL runs through cql-execution and payer gap reports exist, but no full measure packages are loaded |
| Security | ATNA / BALP AuditEvent | 1.1 | works | tests/interop-fhir.mjs, tests/security.mjs |
| Security | Consent on every read and disclosure | 4.0.1 | works | tests/consent.mjs covers FHIR R4/R5, IPS, purpose of use and break-the-glass; tests/xds.mjs covers document sharing; tests/udap.mjs covers partner organisations; Bulk, CDS prefetch, HL7 outbound and ECG export use the same check |
| Identity | PIXm / PDQm | IHE ITI | works | tests/interop-fhir.mjs |
| Identity | PIX / PDQ over v2 (QBP Q23 and Q22) | 2.5.1 | partly | the messages map to FHIR and back (tests/interop-roundtrip.mjs), but there is no RSP K23/K22 responder on MLLP yet |
| HL7 v2 | ADT A01–A08, A11, A13, A28, A31, A40 | 2.5.1 | works | tests/interop-roundtrip.mjs (v2→FHIR→v2); applied to charts in tests/beds.mjs and tests/lab.mjs |
| HL7 v2 | SIU, MDM, DFT, RDE, RDS, RAS, VXU, OUL, MFN applied to charts | 2.5.1 | works | tests/hl7-apply.mjs (same write path, lifecycle rules and log as the UI) |
| HL7 v2 | ORM/OML, ORU R01, PCD-01, ACM R40, QBP mapping | 2.5.1 | works | tests/interop-roundtrip.mjs |
| HL7 v2 | MLLP transport | — | works | listener when HL7_MLLP_PORT is set (docs/HL7V2.md); needs raw TCP (see Hosting) |
| HL7 v2 | IHE LTW, LAW, SWF (v2 parts) | — | partly | the message shapes are covered, but they have not been run through IHE Gazelle |
| Imaging | DICOMweb QIDO-RS, WADO-RS, STOW-RS | PS3.18 | works | tests/pacs.mjs, tests/dicom-roundtrip.mjs |
| Imaging | UPS-RS workitems | PS3.18 | works | tests/dimse.mjs |
| Imaging | DIMSE C-ECHO, C-STORE, C-FIND, C-MOVE, C-GET, modality worklist, MPPS, storage commitment | PS3.4/3.7 | works | tests/dimse.mjs (server/dimse/gateway.py, a separate pynetdicom process; tested with pynetdicom) |
| Imaging | GSPS, KOS, SR, SEG | PS3.3 | partly | SR, SEG and GSPS objects can be saved with a study and are read for display; they are stored separately and are not listed by QIDO-RS; KOS is not written |
| Imaging | IHE SWF, IID, PIR, XDS-I, AIR | — | partly | the SWF building blocks (worklist, MPPS, storage commitment) work; XDS-I, AIR and PIR are not built |
| Pathology | DICOM WSI | Sup 145 | works | tests/slides.mjs |
| ECG | DICOM 12-lead and general ECG waveform export | PS3.3 | works | tests/ecg-export.mjs (lossless round trip; also read back by pydicom) |
| ECG | HL7 aECG export | R1 | works | tests/ecg-export.mjs |
| Insurance | Da Vinci CRD, DTR, PAS, CDex, PDex, US Drug Formulary, Plan-Net, PCT | 2.0.1 / 2.0.1 / 2.0.1 / 2.0.0 / 2.0.0 / 2.0.1 / 1.1.0 / 1.1.0 | works | tests/davinci.mjs; validator against each guide's package: 0 errors. The official Inferno-based Da Vinci test kits need Docker (or a public URL for the hosted Inferno), so they were not run |
| Insurance | Notifications, Risk Adjustment, Member Attribution, DEQM, Postable Remittance | STU1–2 | partly | our own implementation in lib/payer (tests/insurance.mjs), not yet checked against those guides' profiles |
| X12 | 270/271, 276/277, 278, 837P, 837I, 835, 834, 275, 999, 277CA | 005010 | works | tests/insurance.mjs |
| X12 | 837D, 820, TA1 | 005010 | works | tests/interop-roundtrip.mjs (X12→record→X12) |
| X12 | CAQH CORE operating rules | — | partly | envelopes and acknowledgements exist; CORE connectivity and certification are a vendor process |
| Pharmacy | NCPDP SCRIPT | 2017071 | planned | would add NewRx, RxRenewal, CancelRx and RxFill to and from community pharmacies (the standard needs NCPDP membership) |
| Lab | LIVD | 1.0 | partly | $translate uses a LIVD file when one is loaded; none is bundled |
| Devices | ISO/IEEE 11073 SDC (BICEPS model) to Device, DeviceMetric, Observation and alarms | 10207 | works | tests/sdc.mjs, with simulated monitor, ventilator and pump (scripts/sdc-sim.mjs). DPWS discovery and SOAP transport are not built: a gateway posts the BICEPS XML |
| Devices | IEEE 1752.1 / Open mHealth | 2021 | partly | wearable series exist (tests/rpm.mjs), but there is no schema-validated ingestion |
| Documents | C-CDA R2.1: CCD, discharge, referral, consult, progress | R2.1 | works | tests/interop-roundtrip.mjs (C-CDA→FHIR→C-CDA); not yet checked with the ONC C-CDA validator |
| Documents | IHE XDS.b registry and repository (ITI-41, 18, 43) | ITI TF | works | tests/xds.mjs; the documents travel inline as base64, not as MTOM/XOP |
| Documents | IHE XCA (ITI-38, 39), initiating and responding, with a simulated second hospital | ITI TF | works | tests/xds.mjs, scripts/xca-peer.mjs |
| Documents | IHE MHD (ITI-65, 67, 68) | 4.2 | works | tests/xds.mjs |
| Documents | Direct messaging | 1.3 | planned | would add secure email of C-CDA documents through a HISP (needs a HISP account and DirectTrust certificates) |
| Documents | TEFCA / Carequality / CommonWell | — | planned | XCA, XDS.b, PIXm/PDQm and UDAP are the technical base; joining needs a QHIN or implementer agreement and its onboarding tests |
| Public health | eICR and RR (eCR) | 3.1 | planned | would add the electronic initial case report to AIMS/RCKMS and the reportability response back |
| Public health | ELR, VXU/QBP to registries, syndromic surveillance | 2.5.1 | partly | ORU and VXU/QBP mapping exists; the registry and syndromic feeds are not sent (blocked while RESTRICTED_DATA=true) |

## What can't run on Cloud Run, and how to host it
Cloud Run only accepts HTTP(S). **MLLP** (HL7 v2) and **DIMSE** (DICOM) need raw TCP. Run `server/dimse/gateway.py`
(pip install -r server/dimse/requirements.txt; set APP_URL, DIMSE_GATEWAY_KEY, DIMSE_PORT and DIMSE_AE_TABLE) and the MLLP listener on a small
Compute Engine VM or a GKE service behind an internal TCP load balancer reached over VPN or Interconnect. They forward to
Cloud Run over HTTPS with their own keys, and each key works only on its own paths. SDC devices sit on the device network: a
gateway there posts BICEPS XML to /api/sdc (SDC_GATEWAY_KEY). XCA partners call /xds/soap with XCA_PEER_KEY, and outbound
XCA, Subscriptions and registry feeds need egress, which RESTRICTED_DATA blocks. UDAP needs UDAP_TRUST_ANCHORS, UDAP_SERVER_CERT and UDAP_SERVER_KEY.

## Licences needed before real use
- **X12** implementation guides (X12.org licence) for production 5010 conformance.
- **NCPDP** SCRIPT and Telecommunication (NCPDP membership), and Surescripts certification for live e-prescribing.
- **CPT** (AMA licence).
- **SNOMED CT** (free in the US through the NLM UMLS licence; affiliate licence elsewhere). LOINC, ICD-10-CM, HCPCS, CVX, NUCC and NDC are free.
- DICOM, HL7 (FHIR, v2, C-CDA, aECG), IHE profiles, IEEE 11073 SDC nomenclature lookups (NIST RTMMS) are free to implement.

## Official test suites to run next
ONC Inferno (US Core, SMART, Bulk, (g)(10)) and the Inferno-based Da Vinci test kits (all need Docker); HL7 Connectathons;
IHE Gazelle and the IHE Connectathon (PIX/PDQ, XDS, XCA, MHD, ATNA, SWF); the NIST HL7 v2 tools (immunization, ELR,
syndromic); the CDS Hooks sandbox; the ONC C-CDA validator (SITE); dicom3tools/dciodvfy for DICOM objects; the SDC test
tools of OR.NET/sdc11073; and the HL7 FHIR Validator in CI.
