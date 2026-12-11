# Incident runbook

For people running the platform. Every incident follows the same five moves: **stop, preserve, look, fix, record.** Nothing in the log can be edited or deleted, so preserving mostly means not resetting the database.

## 1. A wrong-patient event

1. Stop work on that chart.
2. In PACS, check the DICOM `PatientID` against the linked chart's MRN; upload refuses a mismatch, so look at the study's history for how it was linked.
3. Use time travel ("View as of") in the EHR to see what each person saw when they acted.
4. Correct the affected records by amendment. Record who was told.

## 2. A patient is in the wrong bed

1. In the Beds app, open the tile and check the patient against the chart (name and MRN are on the tile and in the dialog). The bed's dialog links to the movement history; `GET /api/beds/movements/<encounterId>` is the same record.
2. Find out how it happened: `GET /api/audit/log` and look for the `bed.assign` or `bed.transfer` step for that bed; its `who` names the person.
3. Put the patient right: transfer them to the correct bed from the tile (a reason is asked for) rather than editing `Encounter.location` by hand, so the old bed goes to cleaning and the movement record stays whole. If the correct bed is occupied, the board says by whom; sort that patient first.
4. Use "View as of" on the board and in the EHR to see what the bed manager saw when they assigned.
5. If the wrong assignment broke a unit rule (isolation, sex of bay), check why the rule did not fire: the unit may not declare it (`urn:hospital-desktop:unit-isolation`, `urn:hospital-desktop:sex-of-bay` on the unit Location) or the patient's isolation may not have been recorded on the Encounter.
## 3. An unverified medication was given

1. In the action log (`GET /api/audit/log`), filter for `safety.override` with `alert: unverified-stat`: it names who recorded the emergency override, when, the reason (`why`) and the order. If there is no such step, the dose was given outside the workflow: look for a `MedicationAdministration` (part A.5) whose order has no `urn:hospital-desktop:verified` extension, and for `role.refuse` steps with `verify` around that time (someone tried to move the order to active).
2. Open the order's history (`GET /fhir/R4/MedicationRequest/{id}/_history`): it should still be `pending-verification` with the override extension; `active` without a `pharmacy.verify` or `pharmacy.verify-change` step means the store was written outside the API.
3. In the Pharmacy queue the order sits at the top labelled "Given before verification: retrospective review". The pharmacist reviews it now; a `pharmacy.reject` after the fact is the signal to tell the prescriber and the ward.
4. Check the `DetectedIssue` records for that order: an open `allergy` or `drug-interaction` finding at the time of the dose is the thing to act on first.

## 4. Real patient data was loaded by mistake

This platform must not hold real data. If it happens:

1. **Stop the server.**
2. Do not export, back up or copy anything further.
3. Delete the local data directory (`data/`: database, DICOM files, slides, keys) and any backups or exports made since the load. The append-only log cannot be selectively cleaned, so the whole database goes.
4. Check that nothing was committed: `npm run check`, and inspect the repository history for data files.
5. If external CDS services or outbound HL7 were enabled, assume the data left the machine and follow your organisation's breach process.
6. Record what was loaded, when, by whom and what was deleted.

## 5. The database will not open or looks wrong

1. Stop the server. Copy `data/app.sqlite`, `data/app.sqlite-wal` and `data/app.sqlite-shm` somewhere safe before trying anything.
2. Restore the last good backup: `npm run db:backup -- --restore backups/<file>.sqlite`.
3. Run `npm run db:migrate` and start the server.
4. Work since the backup is lost. Say so in the record.

## After any incident

Write down: what happened, how it was noticed, the records involved, what was stopped and when, what was changed, and what test now covers it. Keep any backup taken until the write-up is agreed.

## 6. A wrong medication was given

1. In the action log (`GET /api/audit/log`), filter for `mar.given`, `safety.override` (alerts `five-rights:*`, `allergy-at-administration`, `unverified-stat`) and `pharmacy.*` around the time of the dose: the log shows the scans, who gave it, the witness, which check failed and the typed override reason.
2. Read the `MedicationAdministration` and its `_history`; mark it entered in error from the MAR (recorder only, reason required) so the grid and the work list no longer count it.
3. If the order itself was wrong, discontinue it with a reason and let pharmacy review the verification decision (`DetectedIssue` records show which checks fired).
