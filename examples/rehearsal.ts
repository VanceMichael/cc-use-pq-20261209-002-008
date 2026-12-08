import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { arrival, heldSurvey, request, sampleKey, setup } from './scenario.js';
import { createDeskServer } from '../src/desk/server.js';
import { decodeSurvey, encodeSurvey } from '../src/protocol/survey.js';
import { verifyReceipt } from '../src/custody/receipt.js';
import { explainReceipt } from '../src/desk/inspection.js';

const desk = setup();
const server = createDeskServer(desk);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address() as AddressInfo;
const base = `http://127.0.0.1:${address.port}`;

const upload = (data: Buffer) => fetch(base + '/surveys', {
  method: 'POST', body: new Uint8Array(data), headers: { 'content-type': 'application/octet-stream' },
});
const post = (path: string, data: unknown) => fetch(base + path, {
  method: 'POST', body: JSON.stringify(data), headers: { 'content-type': 'application/json' },
});

try {
  const first = encodeSurvey(arrival);
  const end = encodeSurvey(heldSurvey());
  let response = await upload(first);
  assert.equal(response.status, 201);
  await response.json();
  response = await upload(end.subarray(0, -1));
  assert.equal(response.status, 400);
  await response.json();
  response = await upload(end);
  assert.equal(response.status, 201);
  assert.equal((await response.json()).assessment.state, 'hold');
  response = await post('/handoffs', request);
  assert.equal(response.status, 409);
  await response.json();
  response = await post('/surveys/RET-1/clearance', {
    reviewer: 'CURATOR', institution: 'OWNER', evidence: '实物现场复核，无须隔离保管', decidedAt: 450,
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).state, 'reviewed');
  response = await post('/handoffs', request);
  assert.equal(response.status, 201);
  const bytes = Buffer.from(await response.arrayBuffer());
  const receipt = verifyReceipt(bytes, sampleKey);
  assert.equal(receipt.clearedBy, 'CURATOR');
  const check = explainReceipt(receipt, decodeSurvey(first), decodeSurvey(end));
  assert.equal(check.consistent, true);
  response = await fetch(base + '/loans/DRUM-17');
  const view = await response.json();
  assert.equal(view.loan.custodian, 'OWNER');
  assert.equal(view.loan.status, 'returned');
  console.log(JSON.stringify({ handoff: receipt.id, custody: view.loan.custodian, audit: check }));
} finally {
  server.close();
  server.closeAllConnections();
  await once(server, 'close');
  desk.close();
}
