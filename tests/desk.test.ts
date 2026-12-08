import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request as http } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { acceptArrival, arrival, heldSurvey, plan, request, returned, sampleKey, setup } from '../examples/scenario.js';
import { verifyReceipt } from '../src/custody/receipt.js';
import { CollectionDesk } from '../src/desk/desk.js';
import { explainReceipt, readOfflinePacket } from '../src/desk/inspection.js';
import { createDeskServer } from '../src/desk/server.js';
import { MAX_PACKET } from '../src/protocol/format.js';
import { decodeSurvey, encodeSurvey } from '../src/protocol/survey.js';

async function temp(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), 'collection-desk-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function server(t: TestContext) {
  const desk = setup();
  const listener = createDeskServer(desk);
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = (listener.address() as AddressInfo).port;
  t.after(async () => {
    const closed = once(listener, 'close');
    listener.close();
    listener.closeAllConnections();
    await closed;
    desk.close();
  });
  const url = `http://127.0.0.1:${port}`;
  const get = (path: string) => fetch(url + path);
  const post = (path: string, data: unknown) => fetch(url + path, {
    method: 'POST', body: JSON.stringify(data), headers: { 'content-type': 'application/json' },
  });
  const upload = (data: Buffer) => fetch(url + '/surveys', {
    method: 'POST', body: new Uint8Array(data), headers: { 'content-type': 'application/octet-stream' },
  });
  return { desk, get, post, upload, port };
}

test('offline evidence can be reopened after process restart with competing connections seeing one receipt', async t => {
  const path = join(await temp(t), 'register.sqlite');
  const first = setup(path);
  acceptArrival(first);
  first.intake.accept(encodeSurvey(returned));
  first.close();
  const left = new CollectionDesk(path, sampleKey);
  const right = new CollectionDesk(path, sampleKey);
  try {
    const issued = left.custody.issue(request);
    assert.equal(right.lookup(plan.id).loan.status, 'returned');
    assert.deepEqual(right.custody.receipt(request.id), issued.receipt);
    assert.equal(right.custody.issue(request).repeated, true);
    assert.equal(right.history(plan.id, 0, 20).filter(row => row.action === 'handoff-issued').length, 1);
    const listed = right.register({ after: '', stage: 'returned', limit: 1 });
    assert.equal(listed.data[0].custodian, plan.owner);
  } finally {
    left.close();
    right.close();
  }
});

test('audit binds the signed return and checks independent arrival observations', t => {
  const desk = setup();
  t.after(() => desk.close());
  const first = encodeSurvey(arrival);
  const end = encodeSurvey(returned);
  desk.intake.accept(first);
  desk.intake.accept(end);
  const issued = desk.custody.issue(request);
  const receipt = verifyReceipt(issued.receipt, sampleKey);
  assert.throws(() => verifyReceipt(issued.receipt, Buffer.alloc(32)), /could not be verified/);
  const invalid = Buffer.from(issued.receipt);
  invalid[invalid.length - 1] ^= 1;
  assert.throws(() => verifyReceipt(invalid, sampleKey), /could not be verified/);
  const before = decodeSurvey(first);
  const after = decodeSurvey(end);
  assert.deepEqual(explainReceipt(receipt, before, after), {
    consistent: true, receipt: request.id, checkedMeasurements: 3, issues: [],
  });
  const alternative = decodeSurvey(encodeSurvey({
    ...arrival, readings: [{ ...arrival.readings[0], value: 20 }, ...arrival.readings.slice(1)],
  }));
  const audit = explainReceipt(receipt, alternative, after);
  assert.equal(audit.consistent, false);
  assert.deepEqual(audit.issues.map(issue => [issue.kind, issue.scope]), [['delta', 'BASE/width']]);
  const reissued = decodeSurvey(encodeSurvey({ ...returned, id: 'RET-CHANGED', observedAt: 501 }));
  assert.deepEqual(explainReceipt(receipt, before, reissued).issues.map(issue => issue.kind), ['binding', 'dates']);
});

test('offline files are read under a strict byte budget', async t => {
  const dir = await temp(t);
  const bytes = encodeSurvey(arrival);
  const packet = join(dir, 'survey.bin');
  await writeFile(packet, bytes);
  assert.deepEqual(await readOfflinePacket(packet, bytes.length), bytes);
  await assert.rejects(readOfflinePacket(packet, bytes.length - 1), /byte limit/);
  await assert.rejects(readOfflinePacket(dir, bytes.length), /regular packet file/);
  await assert.rejects(readOfflinePacket(join(dir, 'unknown.bin'), bytes.length), /ENOENT/);
});

test('HTTP records protocol failures before review and returns a stable signed artifact after review', async t => {
  const app = await server(t);
  const wire = encodeSurvey(heldSurvey());
  const started = await app.upload(encodeSurvey(arrival));
  assert.equal(started.status, 201);
  await started.json();
  const bad = await app.upload(wire.subarray(0, -1));
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, 'invalid');
  let card = await (await app.get('/loans/DRUM-17')).json();
  assert.equal(card.assessment, null);
  const valid = await app.upload(wire);
  assert.equal(valid.status, 201);
  assert.equal((await valid.json()).assessment.state, 'hold');
  const held = await app.post('/handoffs', request);
  assert.equal(held.status, 409);
  assert.match((await held.json()).error, /review blocks/);
  const decision = await app.post('/surveys/RET-1/clearance', {
    reviewer: 'CURATOR', institution: 'OWNER', evidence: 'Examination completed', decidedAt: 450,
  });
  assert.equal(decision.status, 200);
  assert.equal((await decision.json()).state, 'reviewed');
  const outgoing = await app.post('/handoffs', request);
  assert.equal(outgoing.status, 201);
  assert.equal(outgoing.headers.get('content-type'), 'application/octet-stream');
  const actual = Buffer.from(await outgoing.arrayBuffer());
  assert.equal(verifyReceipt(actual, sampleKey).clearedBy, 'CURATOR');
  assert.deepEqual(Buffer.from(await (await app.get('/handoffs/HANDOFF-1/receipt')).arrayBuffer()), actual);
  assert.deepEqual(Buffer.from(await (await app.get('/surveys/RET-1/packet')).arrayBuffer()), wire);
  card = await (await app.get('/loans/DRUM-17')).json();
  assert.equal(card.loan.status, 'returned');
  assert.equal(card.handoff.id, request.id);
  const log = await (await app.get('/loans/DRUM-17/history?after=0&limit=20')).json();
  assert.deepEqual(log.map((entry: { action: string }) => entry.action), [
    'loan-opened', 'arrival-recorded', 'return-measured', 'clearance-recorded', 'handoff-issued',
  ]);
});

test('HTTP validates readable JSON, identifiers and register queries independently', async t => {
  const app = await server(t);
  for (const path of ['/loans?limit=0', '/loans?limit=2&limit=3', '/loans?stage=missing',
    '/loans?before=bar', '/loans?after=%2F', '/loans/%E0', '/loans/DRUM-17/history?after=-1']) {
    const response = await app.get(path);
    assert.equal(response.status, 400, path);
    assert.equal((await response.json()).code, 'invalid');
  }
  assert.equal((await app.get('/loans/MISSING')).status, 404);
  assert.equal((await app.post('/institutions', { id: 3 })).status, 400);
  assert.equal((await app.post('/loans', { ...plan, zones: null })).status, 400);
  assert.equal((await app.post('/surveys', [])).status, 400);
  assert.equal((await app.post('/missing', {})).status, 404);
  const results = await (await app.get('/loans?stage=expected&limit=1')).json();
  assert.equal(results.next, null);
  assert.equal(results.data[0].id, plan.id);
});

test('oversized chunked requests are rejected and a following valid upload still works', async t => {
  const app = await server(t);
  const received = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http({ hostname: '127.0.0.1', port: app.port, path: '/surveys', method: 'POST',
      headers: { 'content-type': 'application/octet-stream' } }, res => {
      let data = '';
      res.setEncoding('utf8').on('data', chunk => { data += chunk; });
      res.once('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
      res.once('error', reject);
    });
    req.once('error', reject);
    for (let size = 0; size < MAX_PACKET; size += 8192) {
      req.write(Buffer.alloc(8192));
    }
    req.end(Buffer.of(0));
  });
  assert.equal(received.status, 413);
  assert.equal(JSON.parse(received.body).code, 'too-large');
  assert.equal(app.desk.lookup(plan.id).loan.status, 'expected');
  const good = await app.upload(encodeSurvey(arrival));
  assert.equal(good.status, 201);
  assert.equal((await good.json()).survey.id, arrival.id);
});

test('concurrent matching HTTP retries make just one business decision', async t => {
  const app = await server(t);
  const packet = encodeSurvey(arrival);
  const both = await Promise.all([app.upload(packet), app.upload(packet)]);
  assert.deepEqual(both.map(row => row.status).sort(), [200, 201]);
  const results = await Promise.all(both.map(row => row.json()));
  assert.deepEqual(results.map(row => row.repeated).sort(), [false, true]);
  assert.equal(app.desk.history(plan.id, 0, 50).filter(row => row.action === 'arrival-recorded').length, 1);
  const conflict = await app.upload(encodeSurvey({ ...arrival, observedAt: 201 }));
  assert.equal(conflict.status, 409);
  assert.equal(app.desk.lookup(plan.id).surveys[0].observedAt, arrival.observedAt);
});
