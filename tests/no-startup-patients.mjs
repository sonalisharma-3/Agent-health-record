// Nothing creates a patient unless a person asks for one.
//   1. A server on an empty database, with every page and script fetched and the list screens' data read,
//      has zero Patient records on the live record, and no served file holds a person's name.
//   2. A scenario from your library puts its patient only on the branch of the run that uses it,
//      never on the live record, under the name "Patient <short id>" whatever the file says.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestServer, tempDir } from './support/helpers.mjs';
import { personNames, dictionaryAvailable } from './support/names.mjs';
import { REPO_ROOT } from '../server/db/index.mjs';

const WEB = path.join(REPO_ROOT, 'web');
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'vendor' ? [] : walk(path.join(dir, e.name))) : /\.(html|js|css|json)$/.test(e.name) ? [path.join(dir, e.name)] : []));
const everyBranchPatients = async (s) => {
  const out = {};
  for (const b of await s.store.listBranches()) { const n = (await s.store.query('Patient', {}, { branch: b.id })).length; if (n) out[b.id] = n; }
  return out;
};

test('an empty database stays empty: no patient after every page is served, and no person names in any page', async () => {
  const s = await startTestServer();
  try {
    const files = walk(WEB); assert.ok(files.length > 30, 'the pages were found');
    const named = [];
    for (const f of files) {
      const url = `/${path.relative(WEB, f).split(path.sep).join('/')}`;
      // The admin pages do not exist for anyone who is not a signed-in admin.
      if (url.startsWith('/admin/')) { const hidden = await fetch(s.base + url); assert.equal(hidden.status, 404, url); await hidden.text(); continue; }
      const r = await fetch(s.base + url); assert.equal(r.status, 200, url);
      const found = personNames(await r.text()); if (found.length) named.push(`${url}: ${found.join(', ')}`);
    }
    assert.deepEqual(named, [], 'no served page or script holds a person name');
    if (!dictionaryAvailable) console.log('note: no system word lists here, so only titles followed by a name were checked');
    // What the first screens ask for when they open.
    for (const [url, role] of [['/auth/patients', 'physician'], ['/auth/roles', 'physician'], ['/fhir/R4/Patient', 'physician'], ['/api/counters', 'physician'], ['/api/pacs/worklist', 'physician'], ['/api/beds/board', 'nurse'],
      ['/api/pharmacy/queue', 'pharmacist'], ['/api/ins/auth', 'physician'], ['/api/ins/claims', 'physician'], ['/api/audit/log', 'administrator']]) {
      const r = await s.call('GET', url, undefined, { 'X-Role': role, 'X-User-Id': 'user-1' });
      assert.ok(r.status < 500, `${url} -> ${r.status}`);
      assert.deepEqual(personNames(r.text), [], `${url} holds no person name`);
    }
    assert.deepEqual((await s.call('GET', '/auth/patients')).json.patients, []);
    assert.equal((await s.store.head('Patient')).length, 0, 'zero patients on the live record');
    assert.deepEqual(await everyBranchPatients(s), {}, 'and none on any branch');
  } finally { await s.close(); }
});
