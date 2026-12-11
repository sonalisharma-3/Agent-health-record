# Licences

This project is Apache-2.0. Every dependency or library it uses must have a permissive licence (MIT, BSD, Apache-2.0 or similar) that allows commercial use. Nothing is copied from GPL, LGPL, AGPL or non-commercial-only projects. Each entry: what, version, where it came from, checksum where it is a download, and the licence.

## In the repository

| What | Version | Source | Licence | Notes |
|---|---|---|---|---|
| Cornerstone3D (core, tools, DICOM image loader) | see `web/vendor/README.md` | npm, bundled into `web/vendor/` | MIT | radiology viewer |
| OpenSeadragon | see `web/vendor/README.md` | npm, bundled into `web/vendor/` | BSD-3-Clause | whole-slide viewer |

## Added later

| Part | What | Version | Source | Checksum | Licence | Notes |
|---|---|---|---|---|---|---|
| 3 | (none) | | | | | Stays on the OpenSeadragon 5.0.1 already vendored (BSD-3-Clause). Colour deconvolution, tissue and nucleus detection, the classifiers, the wand and the GeoJSON reader and writer are our own code from published methods; no QuPath code. |
| 2 | (none) | | | | | Built on the Cornerstone3D 5.17.1 and vtk.js 36.4.1 already vendored (MIT, BSD-3-Clause). The vendor bundle was rebuilt to also export the vtk.js plane class. Measurement maths, segmentation, DICOM SEG, SR and presentation states are our own code. |


Payer and business office: no new dependency or download. The payer dock icon is an original SVG. Plans, policies, fee schedules, formulary and reason codes are invented in this repository.

Insurance, CQL (2026-11-14): `cql-execution` 3.3.2 and `cql-exec-fhir` 2.2.0, both Apache-2.0, run ELM for the plan's questions. Installed without running install scripts. What they bring in: `@lhncbc/ucum-lhc` 7.1.10 (its own LICENSE.md: terms "based on the BSD open-source license", redistribution allowed for commercial and non-commercial use with the owner notice kept; the UCUM table inside it is under the UCUM licence at ucum.org/license, free to use, not to be altered, notice kept); `luxon`, `immutable`, `xml2js`, `xmlbuilder`, `xmldoc`, `coffeescript`, `csv-parse`, `escape-html`, `jsonfile`, `is-finite`, `string-to-stream`, `readable-stream`, `safe-buffer`, `string_decoder`, `core-util-is`, `isarray`, `process-nextick-args`, `util-deprecate` (MIT); `csv-stringify`, `stream-transform` (BSD-3-Clause); `sax`, `graceful-fs` (BlueOak-1.0.0, permissive; one older `sax` is ISC); `is-integer` (WTFPL or ISC). No GPL, LGPL or AGPL. No CQL library is bundled: ELM arrives with a policy at run time.
pg 8.23.1 (MIT), the PostgreSQL driver, is now a declared dependency (it was installed by hand before).

`onnxruntime-node` (MIT) is still listed in `package.json` from an earlier speech feature that has been removed; nothing in the application uses it, and it can be dropped with `npm uninstall onnxruntime-node`.
