# PACS viewer engines

Plan part D. The viewer page (`web/pacs/app.js`) chooses an engine per series and per layout.

| | Canvas engine (`web/pacs/viewer.js`) | Cornerstone3D engine (`web/pacs/viewer3d.js`) |
|---|---|---|
| Code | Project codec `packages/dicom` (synced copy `web/shared/dicom.js`) | `web/vendor/cornerstone.js`, built by `npm run vendor` and committed |
| Used for | Uncompressed and RLE series; Single, Compare and "3D: axial, coronal, sagittal" (resliced) layouts | JPEG, JPEG-LS, JPEG 2000, HTJ2K series (stack viewport); the Volume layout (true MPR with crosshairs plus 3D volume rendering) |
| Tools | Window/level, pan, zoom, length, cine, presets, invert | The same plus angle and rectangle ROI; crosshairs and trackball rotate in the Volume layout |
| Overlays | Four corners, pane tag | The same text in the same places |

## Vendoring

`scripts/vendor.mjs` runs esbuild once over `@cornerstonejs/core`, `tools`, `dicom-image-loader` and `nifti-volume-loader`, shims the Node built-ins their Emscripten glue imports, bundles the decode and compute workers beside the main file and copies every WebAssembly codec into `web/vendor/codecs/`. The server serves `.wasm` as `application/wasm`. This is the only build step in the repository and its output is committed, so `npm run dev` needs nothing else. Rerun it after changing the pinned versions in `package.json`; `web/vendor/README.md` records versions and licences.

The loader is initialised with `wasmBasePath: '/vendor/codecs/'` and reads images only from `/dicom-web/wado` on this server. Nothing is fetched from a CDN and nothing is reported anywhere.

## Compressed transfer syntaxes

- Parsing: encapsulated pixel data (`{ encapsulated: true, offsets, fragments }`) is read in every file; `write()` emits it for a compressed transfer syntax and refuses the mismatch either way.
- RLE lossless (1.2.840.10008.1.2.5) is encoded and decoded in `packages/dicom` (PackBits segments, most significant byte first), so it works in Node (import, thumbnails, tests) and in the canvas engine.
- The JPEG family is stored and served byte for byte. `pixels()` refuses them in Node with "decoded in the browser viewer, not here"; the browser decodes them through the Cornerstone codecs. The ImagingStudy series carries `urn:hospital-desktop:transfer-syntax` and `urn:hospital-desktop:compression` so the page and the rail know before loading.

## Measurements that persist

Every completed length, angle or ROI is sent to `POST /api/pacs/studies/{id}/annotations` and stored as a preliminary `Observation` (category `image-measurement`, `derivedFrom` the study, `valueQuantity` in mm, deg or mm2, geometry and engine in the `urn:hospital-desktop:annotation` extension). On open the page fetches the study's (and the prior's) annotations and restores each into the engine that drew it. "Clear measurements" cancels them. The write goes through the role tables: radiologists and physicians may create Observations, researchers may not, and the embedded viewer in the labelling workbench never saves.

## Volume layout

`createVolumeLayout` builds one streaming volume from the series' image ids, three orthographic viewports with the CrosshairsTool, StackScroll on the wheel, window/level presets shared with the toolbar, and a VOLUME_3D viewport with the Cornerstone `VIEWPORT_PRESETS` (CT and MR entries) in a selector. Elements are attached before the viewports are enabled so the canvases take the pane size. The layout is offered for any series of at least 8 slices.

Tests: `tests/dicom-roundtrip.mjs`, `tests/pacs.mjs`, `tests/e2e/pacs.mjs`.

## Reading workstation (PLAN-NEXT-ROUND part 2)

See `docs/STATUS.md`, "Part 2. Radiology viewer". Code: `web/pacs/hanging.js` (protocols, shortcuts), `web/pacs/measure.js` (measurement maths), `web/pacs/segment.js` (segmentation and its 3D view), `web/pacs/workstation.js` (layout picker, measurements and segmentation panels, saved views), `packages/dicom/src/objects.js` (SEG, SR, presentation state, enhanced multi-frame). Tests: `tests/pacs-viewer-maths.mjs` and the PACS browser test.
