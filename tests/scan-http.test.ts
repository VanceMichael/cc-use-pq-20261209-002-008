import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { request as http } from 'node:http';
import type { AddressInfo } from 'node:net';
import { acceptArrivalScan, arrivalScan, buildScanPacket, plan, request, setup,
  type ScanPoint } from '../examples/scenario.js';
import { MAX_SCAN_PACKET } from '../src/protocol/scan-format.js';
import { createDeskServer } from '../src/desk/server.js';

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
  const uploadScan = (data: Buffer) => fetch(url + '/scans', {
    method: 'POST', body: new Uint8Array(data), headers: { 'content-type': 'application/octet-stream' },
  });
  return { desk, get, post, uploadScan, port };
}

const returnPoints: ScanPoint[] = [
  { zone: 'RIM', metric: 'width', position: 0, value: 166 },
  { zone: 'RIM', metric: 'width', position: 1, value: 166 },
  { zone: 'RIM', metric: 'moisture', position: 0, value: 120 },
  { zone: 'BASE', metric: 'width', position: 0, value: 22 },
];

test('HTTP streams a scan, locates anomaly ranges and completes the existing handoff flow', async t => {
  const app = await server(t);
  const arrival = arrivalScan();
  let response = await app.uploadScan(arrival);
  assert.equal(response.status, 201);
  const firstBody = await response.json();
  assert.equal(firstBody.scan.id, 'SCAN-ARR-1');
  // Byte-exact replay is idempotent.
  response = await app.uploadScan(arrival);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).repeated, true);

  const returned = buildScanPacket({ id: 'SCAN-RET-1', phase: 'return', observedAt: 400 }, returnPoints);
  response = await app.uploadScan(returned);
  assert.equal(response.status, 201);
  const accepted = await response.json();
  assert.equal(accepted.assessment.state, 'hold');

  const card = await (await app.get('/loans/DRUM-17')).json();
  assert.deepEqual(card.scans.map((row: { id: string }) => row.id), ['SCAN-ARR-1', 'SCAN-RET-1']);

  const runs = await (await app.get('/scans/SCAN-RET-1/runs')).json();
  assert.deepEqual(runs.data.map((row: { firstPosition: number; lastPosition: number }) =>
    [row.firstPosition, row.lastPosition]), [[0, 1]]);
  const point = await (await app.get('/scans/SCAN-RET-1/points/RIM/width/1')).json();
  assert.equal(point.value, 166);
  assert.equal((await app.get('/scans/SCAN-RET-1/points/RIM/width/99')).status, 404);
  assert.equal((await app.get('/scans/MISSING/runs')).status, 404);

  const blocked = await app.post('/handoffs', { ...request, surveyId: 'SCAN-RET-1' });
  assert.equal(blocked.status, 409);
  const decision = await app.post('/surveys/SCAN-RET-1/clearance', {
    reviewer: 'CURATOR', institution: 'OWNER', evidence: '离线单复核完成', decidedAt: 450,
  });
  assert.equal(decision.status, 200);
  const handoff = await app.post('/handoffs', { ...request, surveyId: 'SCAN-RET-1' });
  assert.equal(handoff.status, 201);
  assert.equal((await (await app.get('/loans/DRUM-17')).json()).loan.status, 'returned');
});

test('HTTP scan uploads reject bad framing without registering anything', async t => {
  const app = await server(t);
  await app.uploadScan(arrivalScan());
  const good = buildScanPacket({ id: 'SCAN-RET-1', phase: 'return', observedAt: 400 }, returnPoints);
  const truncated = good.subarray(0, good.length - 33);
  const response = await app.uploadScan(truncated);
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, 'invalid');
  const card = await (await app.get('/loans/DRUM-17')).json();
  assert.deepEqual(card.scans.map((row: { id: string }) => row.id), ['SCAN-ARR-1']);
  // The late, damaged packet never occupied the id, so the complete one succeeds.
  const retry = await app.uploadScan(good);
  assert.equal(retry.status, 201);
  assert.equal((await retry.json()).scan.id, 'SCAN-RET-1');
});

test('HTTP enforces the scan byte budget while keeping the ordinary survey entry open', async t => {
  const app = await server(t);
  const received = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http({ hostname: '127.0.0.1', port: app.port, path: '/scans', method: 'POST',
      headers: { 'content-type': 'application/octet-stream' } }, res => {
      let data = '';
      res.setEncoding('utf8').on('data', chunk => { data += chunk; });
      res.once('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
      res.once('error', reject);
    });
    req.once('error', reject);
    // A valid envelope whose declared body, together with the digest, crosses
    // the 64 MiB budget: the parser refuses it before the body is consumed.
    const envelope = Buffer.alloc(16);
    Buffer.from('CDSK', 'ascii').copy(envelope);
    envelope[4] = 2;
    envelope[5] = 3;
    envelope.writeUInt32LE(MAX_SCAN_PACKET - 15, 8);
    req.end(envelope);
  });
  assert.equal(received.status, 413);
  assert.equal(JSON.parse(received.body).code, 'too-large');
  assert.equal(app.desk.lookup(plan.id).loan.status, 'expected');
  // The original small-packet survey endpoint is unaffected.
  const { encodeSurvey } = await import('../src/protocol/survey.js');
  const { arrival } = await import('../examples/scenario.js');
  const classic = await fetch(`http://127.0.0.1:${app.port}/surveys`, {
    method: 'POST', body: new Uint8Array(encodeSurvey(arrival)),
    headers: { 'content-type': 'application/octet-stream' },
  });
  assert.equal(classic.status, 201);
});

test('HTTP scan query parameters and metric names are validated', async t => {
  const app = await server(t);
  await acceptArrivalScan(app.desk);
  for (const path of [
    '/scans/SCAN-ARR-1/runs?limit=0',
    '/scans/SCAN-ARR-1/runs?after=-1',
    '/scans/SCAN-ARR-1/conflicts?limit=999',
    '/scans/SCAN-ARR-1/points/RIM/weight/0',
    '/scans/SCAN-ARR-1/points/RIM/width/-2',
  ]) {
    const response = await app.get(path);
    assert.equal(response.status, 400, path);
    assert.equal((await response.json()).code, 'invalid');
  }
});

test('a 64 MiB synthetic scan imports within the 48 MiB resident-memory budget in one pass', () => {
  const helper = join(dirname(fileURLToPath(import.meta.url)), 'memory-import.js');
  const result = spawnSync(process.execPath,
    ['--disable-warning=ExperimentalWarning', '--expose-gc', helper,
      String(64 * 1024 * 1024), '16384'],
    { encoding: 'utf8' });
  if (result.status !== 0) {
    assert.fail(`memory probe failed (${result.status}): ${result.stderr || result.stdout}`);
  }
  const report = JSON.parse(result.stdout.trim().split('\n').at(-1) as string) as {
    packetBytes: number; reads: number; rssDelta: number; totalPoints: number;
    storedPoints: number; runCount: number;
    zones: Array<{ key: string; points: number }>;
  };
  assert.ok(report.packetBytes >= 64 * 1024 * 1024 - 8 && report.packetBytes <= 64 * 1024 * 1024,
    `packet was ${report.packetBytes} bytes, not a 64 MiB packet`);
  assert.ok(report.reads > 100, 'import should consume many sequential reads, not one buffered read');
  assert.ok(report.rssDelta <= 48 * 1024 * 1024,
    `RSS grew by ${(report.rssDelta / 1024 / 1024).toFixed(1)} MiB during import`);
  assert.equal(report.totalPoints, report.storedPoints);
  assert.ok(report.zones.some(zone => zone.key === 'RIM/width' && zone.points > 1_000_000));
});
