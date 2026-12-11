// Copies shared package sources into web/shared so the browser can load them
// directly (there is no bundler). Today that is the DICOM codec from
// packages/dicom, which arrives with the PACS phase.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const targets = [['packages/dicom/src/dicom.js', 'web/shared/dicom.js'], ['packages/dicom/src/objects.js', 'web/shared/dicom-objects.js'], ['server/lib/slide-analysis.mjs', 'web/shared/slide-analysis.js'], ['server/lib/report-templates.mjs', 'web/shared/report-templates.js']];
let copied = 0;
for (const [from, to] of targets) {
  const source = path.join(root, from);
  if (!fs.existsSync(source)) { console.log(`skip ${from} (not present yet)`); continue; }
  fs.copyFileSync(source, path.join(root, to));
  console.log(`synced ${from} -> ${to}`);
  copied += 1;
}
console.log(`${copied} file${copied === 1 ? '' : 's'} synced`);
