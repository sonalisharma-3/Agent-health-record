// Browser test for the payer portal: a nurse at the provider office verifies eligibility and benefits, asks for an
// authorization and looks up its status; the insurer's medical director sees the request under Action required
// and in the status search. No names anywhere: every fixture is made here, by number.
//   PLAYWRIGHT_MODULE=/path/to/playwright/index.js node tests/e2e/payer-portal.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { startTestServer, tempDir } from '../support/helpers.mjs';
import { REPO_ROOT } from '../../server/db/index.mjs';

process.env.PAYER_REFERENCE_FILE = path.join(tempDir('hd-ref-'), 'ref.sqlite');
const ref = await import('../../server/lib/payer/reference.mjs');
const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')); } catch { console.log('SKIPPED: Playwright is not installed. Set PLAYWRIGHT_MODULE to its path to run the browser test.'); process.exit(0); }
const db = ref.openReference(); const rel = Number(db.prepare('INSERT INTO releases (kind, release, source, file, checksum, rows, imported_at) VALUES (?, ?, ?, ?, ?, 1, ?)').run('pfs-rvu', '2024A', 'test fixture built at run time', 'pfs.csv', 'x', '2024-01-01T00:00:00Z').lastInsertRowid);
for (const [code, w, pe] of [['99213', 1.30, 1.33], ['70553', 2.29, 7.0]]) db.prepare('INSERT INTO pfs_rvu (code, modifier, status, work, pe_nonfac, pe_fac, mp, conversion, release) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(code, '', 'A', w, pe, pe, 0.1, 32.7442, rel);

const s = await startTestServer({ webRoot: path.join(REPO_ROOT, 'web') });
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, channel: process.env.CHROME_PATH ? undefined : 'chrome' });
const t = (id) => `[data-testid="${id}"]`;
const errors = []; const steps = [];
const step = async (name, fn) => { try { await fn(); steps.push(name); console.log(`ok - ${name}`); } catch (err) { console.log(`FAILED after ${steps.length} steps: ${name}\n${err.stack || err}`); if (errors.length) console.log(`Console errors:\n${errors.join('\n')}`); await browser.close(); await s.close(); process.exit(1); } };
const newPage = async (user, role, extra = {}) => { const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 } }); await ctx.addInitScript(([u, r, x]) => { localStorage.setItem('hd.role', r); localStorage.setItem('hd.user', u); localStorage.setItem('hd.session', 'in'); localStorage.setItem('hd.wallpaper', 'builtin'); for (const [k, v] of Object.entries(x)) localStorage.setItem(k, v); }, [user, role, extra]); const page = await ctx.newPage(); page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); }); page.on('pageerror', (e) => errors.push(String(e))); return page; };
const unlabelled = (page) => page.evaluate(() => [...document.querySelectorAll('button, input, select, textarea')].filter((el) => !el.dataset.testid || !el.getAttribute('aria-label')).map((el) => el.outerHTML.slice(0, 120)));
const RES = { 'X-Role': 'administrator', 'X-User-Id': 'researcher-1' };
const D0 = new Date(Date.now() - 2 * 864e5).toISOString().slice(0, 10);

await s.call('POST', '/api/ins/profile', { kind: 'academic-medical-center', npi: '1234567893', payerMix: { 'commercial-employer': 1 } }, RES);
const plan = (await s.call('POST', '/api/ins/plans', { type: 'commercial-employer', benefits: { deductible: 50, coinsurance: 0.2, oopMax: 5000 }, network: { all: true }, authRequired: ['70553'], rateSource: 'fee-schedule' }, RES)).json;
await s.call('POST', '/api/ins/policies/confirm', { id: 'head-imaging', version: '1', effective: '2025-01-01', title: 'Imaging of the head', appliesTo: [{ code: '70553' }], criteria: [{ id: 'dx', text: 'A diagnosis of headache or migraine', evidence: { kind: 'diagnosis', codes: ['R51', 'G43'] } }, { id: 'tried', text: 'First-line treatment was tried', evidence: { kind: 'text', any: ['first-line treatment was tried'] } }] }, RES);
const p = (await s.call('POST', '/fhir/R4/Patient', { resourceType: 'Patient', gender: 'female', birthDate: '1980-02-03', identifier: [{ type: { coding: [{ code: 'MR' }] }, value: 'N100130' }] })).json;
await s.call('POST', `/api/ins/coverage/${p.id}`, { plan: plan.id }, RES);
const enc = (await s.call('POST', '/fhir/R4/Encounter', { resourceType: 'Encounter', status: 'in-progress', class: { code: 'AMB' }, subject: { reference: `Patient/${p.id}` }, period: { start: `${D0}T09:00:00Z`, end: `${D0}T09:30:00Z` } })).json;
const note = await s.store.save('DocumentReference', { resourceType: 'DocumentReference', status: 'current', docStatus: 'final', subject: { reference: `Patient/${p.id}` }, context: { encounter: [{ reference: `Encounter/${enc.id}` }] }, type: { text: 'Clinic note' }, content: [{ attachment: { contentType: 'text/plain', data: Buffer.from('Low back pain for two weeks. First-line treatment was tried without relief.').toString('base64') } }] }, { branch: 'main', updatedBy: 'test' });

const nurse = await newPage('nurse-1', 'nurse'); let memberId; let tracking;
await step('Provider office: the portal opens on Action required, with no review workbench', async () => {
  await nurse.goto(`${s.base}/payer/`); await nurse.waitForSelector(t('home-groups'));
  assert.equal(await nurse.locator(t('nav-bench')).count(), 0); assert.equal(await nurse.locator(t('nav-create')).count(), 1);
  assert.match(await nurse.textContent(t('payer-provider')), /1234567893/);
});
await step('Provider office: member search needs two details, finds the member and lists the policy', async () => {
  await nurse.click(t('nav-eligibility')); await nurse.waitForSelector(t('eligibility-form'));
  await nurse.fill(t('member-number-0'), 'N100130'); assert.match(await nurse.textContent(t('member-need-0')), /1 of 2/); assert.equal(await nurse.isDisabled(t('member-search')), true);
  await nurse.fill(t('member-dob-0'), '1980-02-03'); assert.match(await nurse.textContent(t('member-need-0')), /2 of 2/);
  await nurse.click(t('member-add')); await nurse.waitForSelector(t('member-block-1')); assert.equal(await nurse.isDisabled(t('member-search')), true, 'the second member has no details yet');
  await nurse.click(t('member-remove-1')); assert.deepEqual(await unlabelled(nurse), []);
  await nurse.click(t('member-search')); await nurse.waitForSelector(t('result-1'));
  assert.match(await nurse.textContent(t('result-1')), /Patient N100130: 1 policy/); assert.match(await nurse.textContent(t('result-1')), /Active/);
  memberId = (await nurse.getAttribute('[data-testid^="policy-select-"]', 'data-testid')).replace('policy-select-', '');
  await nurse.click(t(`policy-select-${memberId}`)); await nurse.waitForSelector(t('sec-limits'));
});
await step('Provider office: eligibility details show the policy, network status, what is met, cost share by service and detailed benefits', async () => {
  assert.match(await nurse.textContent(t('provider-network')), /in-network/);
  assert.match(await nurse.textContent(t('meter-deductible')), /\$0\.00 of \$50\.00 met/); assert.match(await nurse.textContent(t('meter-oop')), /Remaining: \$5,000\.00/);
  assert.match(await nurse.textContent(t('coverage-table')), /Member pays 20% after the deductible/); assert.match(await nurse.textContent(t('sec-policies')), /70553/);
  await nurse.fill(t('benefit-filter'), 'timely'); assert.equal(await nurse.locator(`${t('benefit-categories')} details`).count(), 1);
  await nurse.click(t('member-id-card')); await nurse.waitForSelector(t('id-card')); assert.match(await nurse.textContent(t('id-card')), new RegExp(memberId)); await nurse.click(t('id-card-close'));
  assert.deepEqual(await unlabelled(nurse), []);
});
await step('Provider office: create an authorization with a diagnosis, a service line, a justification and a signed note; a receipt gives the tracking number', async () => {
  await nurse.click(t('nav-create')); await nurse.waitForSelector(t('create-recipient'));
  await nurse.fill(t('create-member'), memberId); await nurse.click(t('create-lookup')); await nurse.waitForSelector(t('create-who')); assert.match(await nurse.textContent(t('create-who')), /Patient N100130/);
  await nurse.fill(t('create-dx'), 'M54.5'); await nurse.click(t('create-dx-add')); await nurse.waitForFunction(() => /M54\.5/.test(document.querySelector('[data-testid="create-dx-table"]')?.textContent || ''));
  await nurse.fill(t('create-line-from'), D0); await nurse.fill(t('create-line-code'), '70553'); await nurse.click(t('create-line-add')); await nurse.waitForFunction(() => /70553/.test(document.querySelector('[data-testid="create-line-table"]')?.textContent || ''));
  await nurse.fill(t('create-statement'), 'Pain is not improving.'); await nurse.selectOption(t('create-note'), note.id); await nurse.click(t('create-att-add')); await nurse.waitForFunction(() => /Clinic note/.test(document.querySelector('[data-testid="create-att-table"]')?.textContent || ''));
  assert.equal(await nurse.inputValue(t('create-statement')), 'Pain is not improving.', 'what was typed survives a redraw'); assert.deepEqual(await unlabelled(nurse), []);
  await nurse.click(t('create-check')); await nurse.waitForFunction(() => /Authorization is needed/.test(document.querySelector('[data-testid="create-need-result"]')?.textContent || ''));
  await nurse.click(t('create-submit')); await nurse.waitForSelector(t('auth-receipt')); tracking = (await nurse.textContent(t('receipt-number'))).trim(); assert.match(tracking, /^AU[0-9A-F]{8}$/);
  assert.match(await nurse.textContent(t('auth-lines')), /70553/); const att = await nurse.textContent(t('auth-attachments')); assert.match(att, /Medical justification/); assert.match(att, /Clinic note/);
  assert.equal(await nurse.locator(t('decide-approve')).count(), 0, 'no approve or deny on the provider side');
});
await step('Provider office: the status search finds the request by tracking number', async () => {
  await nurse.click(t('nav-status')); await nurse.waitForSelector(t('status-form')); await nurse.fill(t('status-tracking'), tracking); await nurse.click(t('status-search')); await nurse.waitForSelector(t('status-results'));
  assert.equal(await nurse.locator(`${t('status-results')} tbody tr`).count(), 1); assert.match(await nurse.textContent(t('status-results')), /Patient N100130/); assert.deepEqual(await unlabelled(nurse), []);
});
const director = await newPage('director-1', 'payer-medical-director');
await step('Insurer: Action required counts the request, the status search and member search work, and requests cannot be created', async () => {
  await director.goto(`${s.base}/payer/`); await director.waitForSelector(t('home-groups'));
  assert.equal(await director.locator(t('nav-create')).count(), 0); assert.equal(await director.locator(t('nav-bench')).count(), 1);
  const waiting = Number((await director.textContent(t('home-total'))).trim()); assert.ok(waiting >= 1, 'something is waiting');
  await director.goto(`${s.base}/payer/#/status/member/${memberId}`); await director.waitForSelector(t('status-results')); assert.match(await director.textContent(t('status-results')), new RegExp(tracking));
  await director.click(`${t('status-results')} tbody tr`); await director.waitForSelector(t('auth-summary')); assert.match(await director.textContent(t('auth-attachments')), /Medical justification/);
  await director.goto(`${s.base}/payer/#/member/${memberId}`); await director.waitForSelector(t('member-auths')); assert.match(await director.textContent(t('member-auths')), new RegExp(tracking));
  await director.goto(`${s.base}/payer/#/create`); await director.waitForSelector(t('payer-error'));
  await director.goto(`${s.base}/payer/#/bench`); await director.waitForSelector(t('bench-queue')); assert.match(await director.textContent(t('bench-queue')), /Patient N100130/);
});
await step('Rules on the server: a patient cannot use the portal, a search needs two details, and the insurer cannot look up a chart', async () => {
  const dir = { 'X-Role': 'payer-medical-director', 'X-User-Id': 'director-1' };
  assert.notEqual((await s.call('GET', '/api/ins/portal/home', undefined, { 'X-Role': 'patient', 'X-User-Id': 'pt-1' })).status, 200);
  const one = (await s.call('POST', '/api/ins/portal/members/search', { members: [{ memberId }] }, dir)).json; assert.match(one.results[0].error, /at least two/);
  assert.equal((await s.call('GET', `/api/ins/portal/recipient/${memberId}`, undefined, dir)).status, 403);
  assert.equal((await s.call('GET', '/api/ins/portal/auths', undefined, dir)).status, 422);
});
console.log(`\n${steps.length} browser steps passed. Console errors: ${errors.length}.`);
if (errors.length) { console.log(errors.join('\n')); await browser.close(); await s.close(); process.exit(1); }
await browser.close(); await s.close();
