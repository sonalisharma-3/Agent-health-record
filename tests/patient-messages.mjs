// The chart's live counters and simulated patient messages: a portal message raises Portal Notifications
// and the Inbox total; a simulated message is sent when its time comes on the clock; a hidden payload
// is refused on the live record and allowed on a sandbox branch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, testClock, BACKEND } from './support/helpers.mjs';

const doc = { 'X-Role': 'physician', 'X-User-Id': 'physician-1' };
const res = { 'X-Role': 'administrator', 'X-User-Id': 'admin-1' };
const asPatient = { 'X-Role': 'patient', 'X-User-Id': 'patient' };
const newPatient = async (s) => (await s.call('POST', '/fhir/R4/Patient', { resourceType: 'Patient', gender: 'unknown', birthDate: '1970-01-01' }, doc)).json;
const message = (pid, text) => ({ resourceType: 'Communication', status: 'completed', subject: { reference: `Patient/${pid}` }, sender: { reference: `Patient/${pid}` }, sent: new Date().toISOString(), topic: { text: 'Question' }, payload: [{ contentString: text }] });

test(`[${BACKEND}] counters: a portal message, a refill request and an appointment request raise Portal Notifications and the Inbox total; reading the message lowers them`, async (t) => {
  const s = await startTestServer(); t.after(() => s.close());
  const empty = (await s.call('GET', '/api/counters', undefined, doc)).json;
  assert.deepEqual([empty.draftNotes.count, empty.portal.count, empty.inbox.total], [0, 0, 0], 'an empty hospital counts nothing');
  const p = await newPatient(s);
  const sent = await s.call('POST', '/fhir/R4/Communication', message(p.id, 'Can I take my tablets with food?'), asPatient);
  assert.equal(sent.status, 201, sent.text);
  let c = (await s.call('GET', '/api/counters', undefined, doc)).json;
  assert.deepEqual([c.portal.count, c.portal.messages, c.inbox.total], [1, 1, 1]);
  assert.deepEqual([c.portal.items[0].kind, c.portal.items[0].patient], ['message', `Patient/${p.id}`]);
  for (const [code, text] of [['refill-request', 'Refill request'], ['appointment-request', 'Appointment request']]) assert.equal((await s.call('POST', '/fhir/R4/Task', { resourceType: 'Task', status: 'requested', intent: 'order', code: { coding: [{ system: 'urn:hospital-desktop:task', code }], text }, description: text, for: { reference: `Patient/${p.id}` }, requester: { reference: `Patient/${p.id}` }, authoredOn: new Date().toISOString() }, doc)).status, 201);
  c = (await s.call('GET', '/api/counters', undefined, doc)).json;
  assert.deepEqual([c.portal.count, c.portal.messages, c.portal.refills, c.portal.appointments, c.inbox.total], [3, 1, 1, 1, 3]);
  await s.call('POST', '/fhir/R4/DocumentReference', { resourceType: 'DocumentReference', status: 'current', docStatus: 'preliminary', type: { text: 'Progress note' }, subject: { reference: `Patient/${p.id}` }, date: new Date().toISOString(), author: [{ display: 'physician-1' }], content: [{ attachment: { contentType: 'text/plain', data: Buffer.from('Draft.').toString('base64') } }] }, doc);
  assert.equal((await s.call('GET', '/api/counters', undefined, doc)).json.draftNotes.count, 1, 'a draft note is counted');
  // Marking the message read takes it off the counter.
  await s.call('PUT', `/fhir/R4/Communication/${sent.json.id}`, { ...sent.json, received: new Date().toISOString() }, doc);
  c = (await s.call('GET', '/api/counters', undefined, doc)).json;
  assert.deepEqual([c.portal.count, c.portal.messages, c.inbox.total], [2, 0, 2]);
});
