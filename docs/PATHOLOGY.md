# Pathology

Plan part E. A fifth clinical app for whole-slide images: a case worklist, a deep-zoom slide viewer and a sign-out report. Same store, same log and same shared patient context as every other app. Desktop tile "Pathology"; role **Pathologist** (the pathology app in full, the chart read-only plus results, PACS read-only). Physicians, radiologists and laboratory technologists open the pathology app read-only; the lab makes slides for histology requests.

Code: `server/lib/pathology.mjs` (rules), `server/lib/pathology-api.mjs` (`/api/pathology/**`), `server/lib/slides.mjs` (slide register, import, tile routes), `server/lib/tiff.mjs` (TIFF reader and writer), `server/lib/jpeg.mjs` (a small JPEG codec for the generator and the tests), `scripts/gen-slide.mjs`, `web/pathology/` (app and viewer), `web/vendor/openseadragon.js`.

## Data model (E.1)

- **Specimen hierarchy** on FHIR `Specimen` with `parent`: case → part → block → slide. The level is `urn:hospital-desktop:specimen-level`; part, block and slide labels are `identifier` values (`A`, `A1`, `A1-1`). The case carries the accession (`S` + two-digit year + `-` + five digits), the specimen type, collection and receipt times, the gross description (`note`) and the lifecycle from part B (`collected` → `received` → `in-process` → `resulted`).
- **Stains** sit on the slide (`urn:hospital-desktop:stain`): H&E, special stains and immunostains from a small coded list marked unverified (`STAINS` in `pathology.mjs`).
- A **slide image** is an `ImagingStudy` with modality `SM`, linked to its slide `Specimen` (`urn:hospital-desktop:slide-specimen`) and to the order (`basedOn`). Its `urn:hospital-desktop:slide` extension holds the pyramid summary; the tile index lives beside the file.
- The **report** is a `DiagnosticReport` with category `pathology`, `specimen` → the case, sections in extensions (clinical, gross, microscopic, comment, synoptic), the final diagnosis in `conclusion`. The lifecycle rules match radiology: preliminary → final, addendum only after signing, release to the portal is a separate human action.
- **Orders**: "Surgical pathology" and "Cytology" in the EHR order catalogue (category `pathology`, LOINC codes unverified). Accessioning (`POST /api/pathology/cases`) turns the order into a case and notes the accession on the order.

## Formats and tile serving (E.2)

Accepted: JPEG-tiled pyramidal TIFF including the `.svs` layout (directory, tile offsets and byte counts, shared JPEG tables, label and macro directories, microns per pixel from `MPP` or the resolution tags, `AppMag`), classic or BigTIFF, either byte order; and DICOM whole-slide images (VL Whole Slide Microscopy Image, one instance per level, `TILED_FULL`, JPEG frames). Tiles are **never decoded on the server**: a tile is sent as stored, with the TIFF's shared JPEG tables spliced in and an Adobe marker added when the photometric tag says RGB, so the browser receives a complete JPEG.

Refused with a reason: JPEG 2000 (Aperio 33003/33005, 34712), LZW, Deflate, uncompressed or old-style JPEG tiles; a stripped (non-tiled) base image; 16-bit samples; vendor formats (`.ndpi`, `.mrxs`, `.scn`, `.bif`, `.vms`). The import report lists each refusal.

Routes (read-only, any role, `_branch` honoured):

| Route | Notes |
|---|---|
| `GET /pathology/slides/{id}/info` | Dimensions, tile size, levels with scale, microns per pixel, objective power, label availability. Writes one AuditEvent and TraceStep `slide.open` |
| `GET /pathology/slides/{id}/tiles/{level}/{x}_{y}.jpg` | Level 0 is the largest. `Cache-Control: public, max-age=31536000, immutable`, ETag. Out-of-range tiles are 404 |
| `GET /pathology/slides/{id}/label.jpg`, `macro.jpg` | Withheld unless `SHOW_SLIDE_LABELS=true` **and** the patient carries the synthetic (`HTEST`) label: embedded label images can show handwritten patient details. Exports never include them |
| `POST /pathology/slides/upload?patient=<id>[&slide=<Specimen id>]` | A raw file body streamed to disk (never held in memory) and registered; a refused format answers 422 with the reasons |

Storage: `data/slides/<study id>/<file>` plus `index.json` (gitignored; `SLIDES_DIR` overrides). `npm run import -- --slides <folder>` takes the same `--patient`, `--create-patients`, `--source`, `--licence`, `--synthetic`, `--restricted` and `--dry-run` options as the other importers and is idempotent. A slide whose embedded metadata names a different patient id than the patient it is attached to is reported, and the id is kept on the study as `urn:dicom:patient-id` so the wrong-patient checks apply.

`node scripts/gen-slide.mjs --out data/slides/demo.tif` writes a synthetic pyramidal TIFF: procedural tissue texture at 0.5 µm/px (20x), three planted regions of known size and position, a label image, shared JPEG tables on the base level. No slide file is committed.

## Viewer (E.3)

OpenSeadragon 5 (vendored by `npm run vendor`, no CDN) with a custom tile source over the two routes above. Pan, wheel zoom, objective buttons 1x to 40x computed from the scan magnification (greyed beyond the scan), navigator thumbnail, scale bar in µm or mm, rotate, fit, full screen, keyboard pan and zoom. Slide tray on the left grouped part → block → slide with stain badges; side-by-side mode with linked pan and zoom for comparing stains of the same block.

Tools: ruler (µm), area (polygon, µm² or mm²), point counter, arrow and text annotation, rectangle and freehand region. Annotations are stored as `Observation`s (category `slide-annotation`, `derivedFrom` the slide, coordinates in level-0 pixels in `urn:hospital-desktop:annotation`) through `/api/pathology/slides/{id}/annotations`, restored on reload; measurements are TraceSteps like PACS measurements.

Viewed-area tracking: which tile-grid cells were on screen at which magnification and for how long is recorded as coarse telemetry (`viewed` viewer events, cells not pixels) and shown as an optional "Viewed" heat overlay. Dark theme like PACS; the white slide background stays neutral. Every control has a `data-testid` and an `aria-label`.

## Worklist and sign-out (E.4)

- `GET /api/pathology/worklist?queue=my|all&type=&stain=`: priority tiers, my cases and all cases, case lock while open (`POST cases/{id}/open|close`, take-over with `force`), turnaround received → signed against unverified starter targets (STAT 4 h, urgent 1 day, routine 2 days), filters by specimen type and stain, pending-stain indicator, orders awaiting accessioning.
- Case page: clinical history from the order, gross description entered at accessioning (editable, `PUT cases/{id}/gross`), slide tray, prior pathology for the same patient.
- Report: Clinical information, Gross description, Microscopic description, Final diagnosis (required to sign), Comment; optional synoptic checklist from two built-in generic templates marked unverified. Autosave every 30 seconds, sign with confirmation, addendum afterwards, Inbox notice to the ordering clinician (`Pathology report signed`), release to the portal as a separate step. Signing moves the case to `resulted`.
- Request more work: a recut, deeper levels or an additional stain on a block (`POST cases/{id}/addon`) is a `Task` (`urn:hospital-desktop:histology`) that the Lab app lists under "Histology requests"; "Make slide" (`POST cases/{id}/slides/generate`) generates the slide, attaches it to the block and completes the task, so the new slide appears in the tray.
- Critical or unexpected diagnosis: the flag requires who was told and when (`urn:hospital-desktop:critical-communicated`) before the report can be signed, mirroring critical results.

## Tests

`tests/slides.mjs` (codec, TIFF reader on a generated file, JPEG-table splicing produces decodable tiles, bounds, refused formats, DICOM whole-slide grouping, label withheld, idempotent import, wrong-patient metadata), `tests/pathology.mjs` (hierarchy, accession numbers, report lifecycle, sign needs a final diagnosis, add-on stain task, critical diagnosis documentation, lock, annotations, role refusals), `tests/e2e/pathology.mjs` (generate a slide, accession, open the case, 20x, measure a planted region against its known size, annotate, stain request through the lab, sign out, Inbox, release, portal, region labelling, zero console errors).

Unverified: DICOM whole-slide support is built from the standard's TILED_FULL layout and has not been run on vendor exports; the stain, synoptic and turnaround tables are starter sets.
