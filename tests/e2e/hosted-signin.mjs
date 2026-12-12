// Browser test for the hosted sign-in: the private unlock link, the email and role form, Admin offered only to the
// admin's email, a patient who sees only their number, Log out in an app's top bar, the restricted strip, and the admin page.
//   PLAYWRIGHT_MODULE=/path/to/playwright/index.js node tests/e2e/hosted-signin.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { startTestServer } from '../support/helpers.mjs';
import { hashPassword } from '../../server/lib/accounts.mjs';
import { REPO_ROOT } from '../../server/db/index.mjs';
import fs from 'node:fs';
// The admin sign-in and the sign-in log are an optional module (server/lib/signin-admin.mjs) that only the deployed sites have.
const ADMIN_LOG = fs.existsSync(path.join(REPO_ROOT, 'server/lib/signin-admin.mjs'));

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')); } catch { console.log('SKIPPED: Playwright is not installed. Set PLAYWRIGHT_MODULE to its path to run the browser test.'); process.exit(0); }
const KEY = 'unlock-key-for-the-browser-test-0123456789'; const ADMIN = 'owner@mail.test'; const PASSWORD = 'correct horse battery';
const dns = { resolveMx: async (d) => (d === 'mail.test' ? [{ exchange: 'mx.mail.test', priority: 1 }] : Promise.reject(Object.assign(new Error('x'), { code: 'ENOTFOUND' }))), resolve4: async () => Promise.reject(Object.assign(new Error('x'), { code: 'ENOTFOUND' })), resolve6: async () => Promise.reject(Object.assign(new Error('x'), { code: 'ENOTFOUND' })) };
const s = await startTestServer({ webRoot: path.join(REPO_ROOT, 'web'), auth: { email: { secret: 'browser-test-secret-browser-test-secret-01', adminEmails: [ADMIN], adminPasswordHash: await hashPassword(PASSWORD), dns, unlockKey: KEY, restricted: true } } });
for (let i = 0; i < 3; i += 1) await s.store.save('Patient', { resourceType: 'Patient', gender: 'female', birthDate: '1970-01-01', identifier: [{ system: 'urn:hospital-desktop:mrn', type: { coding: [{ code: 'MR' }] }, value: `N20000${i}` }] }, { branch: 'main', updatedBy: 'test' });
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, channel: process.env.CHROME_PATH ? undefined : 'chrome' });
const t = (id) => `[data-testid="${id}"]`; const errors = []; const steps = [];
const step = async (name, fn) => { try { await fn(); steps.push(name); console.log(`ok - ${name}`); } catch (err) { console.log(`FAILED after ${steps.length} steps: ${name}\n${err.stack || err}`); if (errors.length) console.log(`Console errors:\n${errors.join('\n')}`); await browser.close(); await s.close(); process.exit(1); } };
const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } }); const page = await ctx.newPage();
page.on('pageerror', (e) => errors.push(String(e))); page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
const unlabelled = () => page.evaluate(() => [...document.querySelectorAll('button, input, select, textarea')].filter((el) => el.offsetParent !== null && (!el.dataset.testid || !el.getAttribute('aria-label'))).map((el) => el.outerHTML.slice(0, 120)));

await step('locked: the address shows only "Not found"; the unlock link leads to the sign-in page', async () => {
  const r = await page.goto(`${s.base}/`); assert.equal(r.status(), 404); assert.equal((await page.textContent('body')).trim(), 'Not found');
  await page.goto(`${s.base}/unlock/${KEY}`); await page.waitForSelector(t('email-form')); assert.equal(new URL(page.url()).pathname, '/');
  assert.equal(await page.locator(t('restricted-strip')).count(), 0, 'no restricted-data strip');
  assert.equal(await page.isVisible(t('demo-form')), false, 'no "Try as"'); assert.deepEqual(await page.$$eval(`${t('login-role')} option`, (o) => o.map((x) => x.textContent)), ['Administrator', 'Physician', 'Nurse', 'Coder', 'Patient', 'Insurance Payer']);
  assert.deepEqual(await unlabelled(), []);
});
await step('a made-up address is refused; Admin is offered only to the admin\'s email', async () => {
  await page.fill(t('email-input'), 'someone@made-up.test'); await page.click(t('login-submit')); await page.waitForFunction(() => /Please enter a real email address\./.test(document.querySelector('[data-testid="login-note"]').textContent));
  await page.fill(t('email-input'), '  Someone@Mail.Test '); await page.locator(t('email-input')).blur(); await page.waitForFunction(() => document.querySelector('[data-testid="email-input"]').value === 'someone@mail.test');
  await page.waitForTimeout(300); assert.equal(await page.locator(`${t('login-role')} option[value="admin"]`).count(), 0);
  await page.fill(t('email-input'), ADMIN); await page.locator(t('email-input')).blur();
  if (!ADMIN_LOG) { await page.waitForTimeout(300); assert.equal(await page.locator(`${t('login-role')} option[value="admin"]`).count(), 0, 'no Admin without the admin module'); return; }
  await page.waitForSelector(`${t('login-role')} option[value="admin"]`, { state: 'attached' });
  assert.equal(await page.isVisible(t('admin-password')), false); await page.selectOption(t('login-role'), 'admin'); assert.equal(await page.isVisible(t('admin-password')), true);
  await page.fill(t('admin-password'), 'wrong'); await page.click(t('login-submit')); await page.waitForFunction(() => /Admin sign-in failed/.test(document.querySelector('[data-testid="login-note"]').textContent));
});
await step('Patient: no further question; the portal shows the patient number and a Log out button; logging out keeps the browser unlocked', async () => {
  await page.fill(t('email-input'), 'p@mail.test'); await page.locator(t('email-input')).blur(); await page.waitForFunction(() => !document.querySelector('[data-testid="login-role"] option[value="admin"]'));
  await page.selectOption(t('login-role'), 'patient'); await page.click(t('login-submit')); await page.waitForSelector(t('dock'));
  await page.goto(`${s.base}/portal/`); await page.waitForSelector(t('signed-in-as')); const who = await page.textContent(t('signed-in-as')); assert.match(who, /^Signed in as patient N20000\d$/);
  await page.reload(); await page.waitForSelector(t('signed-in-as')); assert.equal(await page.textContent(t('signed-in-as')), who, 'the same patient after a reload');
  assert.equal(await page.locator(t('switch-patient')).count(), 0); assert.equal(await page.locator(t('restricted-strip')).count(), 0);
  assert.equal((await page.goto(`${s.base}/admin/`)).status(), 404);
  await page.goto(`${s.base}/portal/`); await page.click(t('logout')); await page.waitForSelector(t('email-form')); assert.equal((await page.goto(`${s.base}/portal/`)).url().replace(s.base, ''), '/', 'sent back to the sign-in page');
});
if (ADMIN_LOG) await step('Admin: the right password opens the desktop with an Admin link; the admin page lists sign-ins and unlock attempts', async () => {
  await page.goto(`${s.base}/`); await page.waitForSelector(t('email-form')); await page.fill(t('email-input'), ADMIN); await page.locator(t('email-input')).blur(); await page.waitForSelector(`${t('login-role')} option[value="admin"]`, { state: 'attached' });
  await page.selectOption(t('login-role'), 'admin'); await page.fill(t('admin-password'), PASSWORD); await page.click(t('login-submit')); await page.waitForSelector(t('dock'));
  assert.equal(await page.locator(t('admin-link')).getAttribute('hidden'), null, 'the Admin link is there for an admin');
  await page.goto(`${s.base}/admin/`); await page.waitForSelector(t('signins-table')); const rows = await page.textContent(t('signins-table'));
  for (const want of ['p@mail.test', 'someone@made-up.test', 'Bad email', 'Wrong admin password', 'Success', 'N20000']) assert.ok(rows.includes(want), want);
  await page.selectOption(t('filter-result'), 'bad-email'); await page.waitForFunction(() => /^1 sign-in record\./.test(document.querySelector('[data-testid="signins-count"]').textContent));
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click(t('signins-export'))]); assert.equal(dl.suggestedFilename(), 'sign-ins.csv');
  await page.click(t('admin-tab-unlocks')); await page.waitForSelector(t('unlocks-table')); assert.match(await page.textContent(t('unlocks-table')), /Unlocked/); assert.match(await page.textContent(t('unlock-state')), /private unlock is on/);
  assert.deepEqual(await unlabelled(), []);
  await page.click(t('admin-back')); await page.waitForSelector(t('dock')); assert.equal(new URL(page.url()).pathname, '/', 'Back returns to the desktop');
  await page.goto(`${s.base}/ehr/`); await page.waitForSelector(t('logout')); assert.equal((await page.textContent(t('signed-in-as'))).trim(), 'Admin'); assert.equal(await page.locator(t('role-select')).count(), 0, 'the role cannot be switched in the top bar');
});
if (errors.length) { console.log(`Console errors:\n${errors.join('\n')}`); await browser.close(); await s.close(); process.exit(1); }
await browser.close(); await s.close();
console.log(`${steps.length} browser steps passed. Console errors: 0.`);
