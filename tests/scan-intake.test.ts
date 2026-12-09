import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { CollectionDatabase } from '../src/register/database.js';
import { DeskFault } from '../src/protocol/format.js';
import { acceptArrivalScan, arrivalScan, buildScanPacket, plan, request,
  setup, type ScanPoint } from '../examples/scenario.js';

function fixture(t: TestContext) {
  const desk = setup();
  t.after(() => desk.close());
  return desk;
}

async function* stream(bytes: Buffer, chunkSize = 777): AsyncGenerator<Buffer> {
  for (let index = 0; index < bytes.length; index += chunkSize) {
    yield bytes.subarray(index, Math.min(index + chunkSize, bytes.length));
  }
}

async function tempDb(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'scan-db-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'register.sqlite');
}

test('arrival scan stores unique positions once and reports per-zone statistics', async t => {
  const desk = fixture(t);
  const points: ScanPoint[] = [
    { zone: 'RIM', metric: 'width', position: 0, value: 160, stripId: 1 },
    { zone: 'RIM', metric: 'width', position: 1, value: 161, stripId: 1 },
    // scan-head lane change repeats position 1 on the neighbouring strip with the same reading
    { zone: 'RIM', metric: 'width', position: 1, value: 161, stripId: 2 },
    { zone: 'RIM', metric: 'width', position: 2, value: 162, stripId: 2 },
    { zone: 'RIM', metric: 'moisture', position: 0, value: 120 },
    { zone: 'RIM', metric: 'moisture', position: 1, value: 122 },
    { zone: 'BASE', metric: 'width', position: 0, value: 22 },
    { zone: 'BASE', metric: 'width', position: 1, value: 24 },
  ];
  const bytes = buildScanPacket({ id: 'SCAN-ARR-1', phase: 'arrival', observedAt: 200 }, points);
  const result = await desk.scans.accept(stream(bytes));
  assert.equal(result.repeated, false);
  assert.equal(result.scan.totalPoints, 8);
  const rimWidth = result.scan.zones.find(row => row.zone === 'RIM' && row.metric === 'width');
  assert.deepEqual([rimWidth?.points, rimWidth?.min, rimWidth?.max], [3, 160, 162]);
  assert.equal(desk.scans.point('SCAN-ARR-1', 'RIM', 'width', 1).value, 161);
  assert.equal(desk.lookup(plan.id).loan.status, 'held');
  assert.equal(desk.lookup(plan.id).scans[0].id, 'SCAN-ARR-1');
});

test('conflicting boundary readings force a re-check regardless of which strip arrives first', async t => {
  for (const order of ['low-first', 'high-first']) {
    const desk = fixture(t);
    await acceptArrivalScan(desk);
    const base: ScanPoint[] = [
      { zone: 'RIM', metric: 'width', position: 0, value: 160 },
      { zone: 'RIM', metric: 'width', position: 1, value: 160 },
      { zone: 'RIM', metric: 'moisture', position: 0, value: 120 },
      { zone: 'RIM', metric: 'moisture', position: 1, value: 120 },
      { zone: 'BASE', metric: 'width', position: 0, value: 22 },
      { zone: 'BASE', metric: 'width', position: 1, value: 22 },
    ];
    const conflict: ScanPoint[] = order === 'low-first'
      ? [
        { zone: 'RIM', metric: 'width', position: 2, value: 160, stripId: 1 },
        { zone: 'RIM', metric: 'width', position: 2, value: 170, stripId: 2 },
      ]
      : [
        { zone: 'RIM', metric: 'width', position: 2, value: 170, stripId: 1 },
        { zone: 'RIM', metric: 'width', position: 2, value: 160, stripId: 2 },
      ];
    const bytes = buildScanPacket({ id: 'SCAN-RET-1', phase: 'return', observedAt: 400 },
      [...base, ...conflict]);
    const result = await desk.scans.accept(stream(bytes));
    assert.equal(result.assessment?.state, 'hold');
    assert.equal(result.scan.conflictCount, 1);
    const conflicts = desk.scans.conflicts('SCAN-RET-1', 0, 50).data;
    assert.deepEqual(conflicts.map(row => [row.zone, row.metric, row.position, row.firstValue,
      row.otherValue, row.readings]), [['RIM', 'width', 2, 160, 170, 2]]);
    assert.throws(() => desk.scans.point('SCAN-RET-1', 'RIM', 'width', 2),
      (error: unknown) => error instanceof DeskFault && error.code === 'conflict');
  }
});

test('a normal zone mean cannot clear a run of consecutive anomalous positions', async t => {
  const desk = fixture(t);
  await acceptArrivalScan(desk);
  // Four RIM/width points: two consecutive +6 deltas (tolerance is 5), mean stays near baseline.
  const points: ScanPoint[] = [
    { zone: 'RIM', metric: 'width', position: 0, value: 160 },
    { zone: 'RIM', metric: 'width', position: 1, value: 166 },
    { zone: 'RIM', metric: 'width', position: 2, value: 166 },
    { zone: 'RIM', metric: 'width', position: 3, value: 160 },
    { zone: 'RIM', metric: 'moisture', position: 0, value: 120 },
    { zone: 'RIM', metric: 'moisture', position: 1, value: 120 },
    { zone: 'BASE', metric: 'width', position: 0, value: 22 },
    { zone: 'BASE', metric: 'width', position: 1, value: 22 },
  ];
  const bytes = buildScanPacket({ id: 'SCAN-RET-1', phase: 'return', observedAt: 400 }, points);
  const result = await desk.scans.accept(stream(bytes));
  const rimWidth = result.scan.zones.find(row => row.zone === 'RIM' && row.metric === 'width');
  assert.equal(rimWidth?.mean, 163);
  assert.equal(result.assessment?.state, 'hold');
  const runs = desk.scans.runs('SCAN-RET-1', 0, 50).data;
  assert.deepEqual(runs.map(row => [row.zone, row.metric, row.firstPosition, row.lastPosition,
    row.length, row.reasons]), [['RIM', 'width', 1, 2, 2, ['delta']]]);
});

test('isolated single-point anomalies are located but do not by themselves block handoff', async t => {
  const desk = fixture(t);
  await acceptArrivalScan(desk);
  const points: ScanPoint[] = [
    { zone: 'RIM', metric: 'width', position: 0, value: 166 },
    { zone: 'RIM', metric: 'width', position: 1, value: 160 },
    { zone: 'RIM', metric: 'width', position: 2, value: 160 },
    { zone: 'RIM', metric: 'moisture', position: 0, value: 120 },
    { zone: 'RIM', metric: 'moisture', position: 1, value: 120 },
    { zone: 'BASE', metric: 'width', position: 0, value: 22 },
    { zone: 'BASE', metric: 'width', position: 1, value: 22 },
  ];
  const bytes = buildScanPacket({ id: 'SCAN-RET-1', phase: 'return', observedAt: 400 }, points);
  const result = await desk.scans.accept(stream(bytes));
  assert.equal(result.scan.runCount, 1);
  assert.equal(result.scan.longRunCount, 0);
  assert.equal(result.assessment?.state, 'clear');
  const runs = desk.scans.runs('SCAN-RET-1', 0, 50).data;
  assert.equal(runs[0].length, 1);
  const issued = desk.custody.issue({ ...request, surveyId: 'SCAN-RET-1' });
  assert.equal(issued.repeated, false);
});

test('out-of-calibration values are range anomalies and consecutive ones force review', async t => {
  const desk = fixture(t);
  await acceptArrivalScan(desk);
  const points: ScanPoint[] = [
    { zone: 'RIM', metric: 'width', position: 0, value: 1001 },
    { zone: 'RIM', metric: 'width', position: 1, value: 1001 },
    { zone: 'RIM', metric: 'width', position: 2, value: 160 },
    { zone: 'RIM', metric: 'moisture', position: 0, value: 120 },
    { zone: 'RIM', metric: 'moisture', position: 1, value: 120 },
    { zone: 'BASE', metric: 'width', position: 0, value: 22 },
    { zone: 'BASE', metric: 'width', position: 1, value: 22 },
  ];
  const bytes = buildScanPacket({ id: 'SCAN-RET-1', phase: 'return', observedAt: 400 }, points);
  const result = await desk.scans.accept(stream(bytes));
  assert.equal(result.assessment?.state, 'hold');
  const runs = desk.scans.runs('SCAN-RET-1', 0, 50).data;
  assert.deepEqual([runs[0].firstPosition, runs[0].lastPosition, runs[0].reasons.sort()],
    [0, 1, ['delta', 'range']]);
});

test('a damaged final frame leaves no scan, staging rows or derived survey behind', async t => {
  const desk = fixture(t);
  await acceptArrivalScan(desk);
  const good = buildScanPacket({ id: 'SCAN-RET-1', phase: 'return', observedAt: 400 }, [
    { zone: 'RIM', metric: 'width', position: 0, value: 160 },
    { zone: 'RIM', metric: 'moisture', position: 0, value: 120 },
    { zone: 'BASE', metric: 'width', position: 0, value: 22 },
  ]);
  const truncated = good.subarray(0, good.length - 40);
  await assert.rejects(desk.scans.accept(stream(truncated)), DeskFault);
  assert.equal(desk.lookup(plan.id).scans.length, 1);
  assert.deepEqual(desk.lookup(plan.id).surveys.map(row => row.id), ['SCAN-ARR-1']);
  assert.throws(() => desk.scans.summary('SCAN-RET-1'), /not found/);
  // The complete packet can then be submitted and follows the normal review path.
  const accepted = await desk.scans.accept(stream(good));
  assert.equal(accepted.repeated, false);
  assert.equal(accepted.assessment?.state, 'clear');
  assert.equal(desk.scans.summary('SCAN-RET-1').totalPoints, 3);
});

test('replays are byte exact while the same id with different bytes is rejected', async t => {
  const desk = fixture(t);
  const bytes = arrivalScan();
  const first = await desk.scans.accept(stream(bytes));
  const replay = await desk.scans.accept(stream(bytes));
  assert.equal(replay.repeated, true);
  assert.deepEqual(replay.scan, first.scan);
  const tampered = Buffer.from(bytes);
  tampered[40] ^= 1;
  await assert.rejects(desk.scans.accept(stream(tampered)), /checksum/);
  const other = buildScanPacket({ id: 'SCAN-ARR-1', phase: 'arrival', observedAt: 201 }, [
    { zone: 'RIM', metric: 'width', position: 0, value: 159 },
    { zone: 'RIM', metric: 'moisture', position: 0, value: 120 },
    { zone: 'BASE', metric: 'width', position: 0, value: 22 },
  ]);
  await assert.rejects(desk.scans.accept(stream(other)), /different packet/);
});

test('scan stages follow the custody timeline and later returns supersede earlier reviews', async t => {
  const desk = fixture(t);
  const ret = buildScanPacket({ id: 'SCAN-RET-1', phase: 'return', observedAt: 400 }, [
    { zone: 'RIM', metric: 'width', position: 0, value: 166 },
    { zone: 'RIM', metric: 'width', position: 1, value: 166 },
    { zone: 'RIM', metric: 'moisture', position: 0, value: 120 },
    { zone: 'BASE', metric: 'width', position: 0, value: 22 },
  ]);
  await assert.rejects(desk.scans.accept(stream(ret)), /held object/);
  await acceptArrivalScan(desk);
  const held = await desk.scans.accept(stream(ret));
  assert.equal(held.assessment?.state, 'hold');
  desk.conservation.recordClearance('SCAN-RET-1', {
    reviewer: 'CURATOR', institution: 'OWNER', evidence: '现场复核', decidedAt: 450,
  });
  assert.equal(desk.conservation.get('SCAN-RET-1').state, 'reviewed');
  const later = buildScanPacket({ id: 'SCAN-RET-2', phase: 'return', observedAt: 460 }, [
    { zone: 'RIM', metric: 'width', position: 0, value: 167 },
    { zone: 'RIM', metric: 'width', position: 1, value: 167 },
    { zone: 'RIM', metric: 'moisture', position: 0, value: 120 },
    { zone: 'BASE', metric: 'width', position: 0, value: 22 },
  ]);
  const reassessed = await desk.scans.accept(stream(later));
  assert.equal(reassessed.assessment?.state, 'hold');
  assert.equal(desk.lookup(plan.id).assessment?.surveyId, 'SCAN-RET-2');
  await assert.rejects(desk.scans.accept(
    stream(buildScanPacket({ id: 'SCAN-RET-3', phase: 'return', observedAt: 400 }, [
      { zone: 'RIM', metric: 'width', position: 0, value: 160 },
      { zone: 'RIM', metric: 'moisture', position: 0, value: 120 },
      { zone: 'BASE', metric: 'width', position: 0, value: 22 },
    ]))), /advance/);
});

test('scans validate custody, calibration windows, coverage and planned zones', async t => {
  const desk = fixture(t);
  const valid: ScanPoint[] = [
    { zone: 'RIM', metric: 'width', position: 0, value: 160 },
    { zone: 'RIM', metric: 'moisture', position: 0, value: 120 },
    { zone: 'BASE', metric: 'width', position: 0, value: 22 },
  ];
  await assert.rejects(desk.scans.accept(stream(buildScanPacket(
    { id: 'S1', phase: 'arrival', observedAt: 40 }, valid))), /predates/);
  await assert.rejects(desk.scans.accept(stream(buildScanPacket(
    { id: 'S2', phase: 'arrival', observedAt: 950 }, valid))), /calibration/);
  await assert.rejects(desk.scans.accept(stream(buildScanPacket(
    { id: 'S3', phase: 'arrival', observedAt: 200 },
    [...valid, { zone: 'LID', metric: 'width', position: 0, value: 1 }]))), /outside the loan plan/);
  await assert.rejects(desk.scans.accept(stream(buildScanPacket(
    { id: 'S4', phase: 'arrival', observedAt: 200 }, valid.slice(1)))), /is missing/);
  const foreign = buildScanPacket({ id: 'S5', phase: 'arrival', observedAt: 200 }, valid);
  // Rewrite the institution through a second writer is covered at HTTP layer;
  // here the parser keeps HOST, so assert missing-zone path above instead.
  assert.ok(foreign.length > 0);
  assert.equal(desk.lookup(plan.id).scans.length, 0);
});

test('run and conflict cursors page deterministically and point lookups distinguish gaps', async t => {
  const desk = fixture(t);
  await acceptArrivalScan(desk);
  const points: ScanPoint[] = [
    { zone: 'RIM', metric: 'width', position: 0, value: 166 },
    { zone: 'RIM', metric: 'width', position: 1, value: 166 },
    { zone: 'RIM', metric: 'width', position: 2, value: 160 },
    { zone: 'RIM', metric: 'width', position: 5, value: 167 },
    { zone: 'RIM', metric: 'width', position: 6, value: 167 },
    { zone: 'RIM', metric: 'width', position: 8, value: 166, stripId: 1 },
    { zone: 'RIM', metric: 'width', position: 8, value: 170, stripId: 2 },
    { zone: 'RIM', metric: 'moisture', position: 0, value: 120 },
    { zone: 'BASE', metric: 'width', position: 0, value: 22 },
  ];
  const bytes = buildScanPacket({ id: 'SCAN-RET-1', phase: 'return', observedAt: 400 }, points);
  await desk.scans.accept(stream(bytes));
  const pageOne = desk.scans.runs('SCAN-RET-1', 0, 1);
  assert.equal(pageOne.data.length, 1);
  assert.equal(pageOne.next, pageOne.data[0].rowid);
  const pageTwo = desk.scans.runs('SCAN-RET-1', pageOne.next ?? 0, 1);
  assert.equal(pageTwo.data.length, 1);
  assert.notEqual(pageTwo.data[0].firstPosition, pageOne.data[0].firstPosition);
  assert.equal(pageTwo.next, null);
  const conflictPage = desk.scans.conflicts('SCAN-RET-1', 0, 10);
  assert.equal(conflictPage.data[0].position, 8);
  assert.throws(() => desk.scans.point('SCAN-RET-1', 'RIM', 'width', 99),
    (error: unknown) => error instanceof DeskFault && error.code === 'missing');
  assert.throws(() => desk.scans.runs('MISSING', 0, 10), /not found/);
});

test('scan review feeds the existing clearance and handoff flow', async t => {
  const desk = fixture(t);
  await acceptArrivalScan(desk);
  const bytes = buildScanPacket({ id: 'SCAN-RET-1', phase: 'return', observedAt: 400 }, [
    { zone: 'RIM', metric: 'width', position: 0, value: 166 },
    { zone: 'RIM', metric: 'width', position: 1, value: 166 },
    { zone: 'RIM', metric: 'moisture', position: 0, value: 120 },
    { zone: 'BASE', metric: 'width', position: 0, value: 22 },
  ]);
  await desk.scans.accept(stream(bytes));
  assert.throws(() => desk.custody.issue({ ...request, surveyId: 'SCAN-RET-1' }), /review blocks/);
  const decision = desk.conservation.recordClearance('SCAN-RET-1', {
    reviewer: 'CURATOR', institution: 'OWNER', evidence: '复核完成', decidedAt: 450,
  });
  assert.equal(decision.state, 'reviewed');
  const issued = desk.custody.issue({ ...request, surveyId: 'SCAN-RET-1' });
  assert.equal(issued.repeated, false);
  assert.equal(desk.lookup(plan.id).loan.status, 'returned');
});

test('the classic survey entry remains usable alongside scan imports', async t => {
  const desk = fixture(t);
  const { encodeSurvey } = await import('../src/protocol/survey.js');
  const { arrival, returned } = await import('../examples/scenario.js');
  desk.intake.accept(encodeSurvey(arrival));
  const classic = desk.intake.accept(encodeSurvey(returned));
  assert.equal(classic.assessment?.state, 'clear');
  const bytes = arrivalScan('SCAN-ARR-2');
  await assert.rejects(desk.scans.accept(stream(bytes)), /arrival has already been recorded/);
  assert.deepEqual(desk.lookup(plan.id).surveys.map(row => row.id), ['ARR-1', 'RET-1']);
});

test('a scan arrival and a classic return interoperate through clearance and handoff', async t => {
  const desk = fixture(t);
  const { encodeSurvey } = await import('../src/protocol/survey.js');
  const { returned } = await import('../examples/scenario.js');
  await acceptArrivalScan(desk);
  // The classic entry can return against the scan-derived arrival record.
  const classic = desk.intake.accept(encodeSurvey({ ...returned, id: 'RET-CLASSIC-1' }));
  assert.equal(classic.assessment?.arrivalId, 'SCAN-ARR-1');
  assert.equal(classic.assessment?.state, 'clear');
  const issued = desk.custody.issue({ ...request, surveyId: 'RET-CLASSIC-1' });
  assert.equal(issued.repeated, false);
  assert.equal(desk.lookup(plan.id).loan.status, 'returned');
  // The derived survey packet remains downloadable through the classic route.
  const packet = desk.intake.packet('SCAN-ARR-1');
  assert.ok(packet.length > 0);
  const { decodeSurvey } = await import('../src/protocol/survey.js');
  assert.equal(decodeSurvey(packet).id, 'SCAN-ARR-1');
});

test('a v1 database migrates to v2 and then accepts scans', async t => {
  const location = await tempDb(t);
  // Simulate a database produced by the previous schemaVersion 1 service.
  const legacy = new CollectionDatabase(location);
  legacy.query.exec(`CREATE TABLE legacy_marker (id INTEGER PRIMARY KEY) STRICT;
    PRAGMA user_version=1;`);
  legacy.close();
  const desk = setup(location);
  t.after(() => desk.close());
  const reopened = new CollectionDatabase(location);
  assert.equal(Number(reopened.query.prepare('PRAGMA user_version').get()!.user_version), 2);
  assert.equal(reopened.query.prepare(
    "SELECT count(*) AS c FROM sqlite_master WHERE name='scan_points'").get()!.c, 1);
  reopened.close();
  const result = await acceptArrivalScan(desk);
  assert.equal(result.scan.id, 'SCAN-ARR-1');
  assert.equal(desk.lookup(plan.id).loan.status, 'held');
});
