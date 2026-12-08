import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { acceptArrival, arrival, heldSurvey, meter, plan, request, returned, sampleKey, setup } from '../examples/scenario.js';
import { encodeSurvey } from '../src/protocol/survey.js';
import { verifyReceipt } from '../src/custody/receipt.js';

function fixture(t: TestContext) {
  const desk = setup();
  t.after(() => desk.close());
  return desk;
}
const clearance = {
  reviewer: 'CURATOR', institution: 'OWNER', evidence: '复核确认量差来自可接受的位置误差', decidedAt: 450,
};

test('an expected loan has no arrival, comparisons, or receipt', t => {
  const desk = fixture(t);
  const row = desk.lookup(plan.id);
  assert.equal(row.loan.status, 'expected');
  assert.equal(row.loan.custodian, 'HOST');
  assert.equal(row.assessment, null);
  assert.equal(row.handoff, null);
  assert.deepEqual(row.surveys, []);
  assert.deepEqual(row.zones.map(zone => zone.zone), ['BASE', 'RIM', 'RIM']);
  assert.equal(desk.history(plan.id, 0, 20)[0].action, 'loan-opened');
});

test('catalogue setup prevents a second registration with a different loan policy', t => {
  const desk = fixture(t);
  const prior = desk.lookup(plan.id);
  assert.throws(() => desk.catalogue.addLoan({ ...plan, dueAt: 1500 }), /already registered/);
  assert.throws(() => desk.catalogue.addLoan({ ...plan, id: 'LOAN-B', host: 'UNKNOWN' }), /not registered/);
  assert.throws(() => desk.catalogue.addLoan({
    ...plan, id: 'LOAN-C', zones: [...plan.zones, plan.zones[0]],
  }), /duplicate expected/);
  assert.throws(() => desk.catalogue.addLoan({
    ...plan, id: 'LOAN-D', owner: plan.host,
  }), /different institutions/);
  assert.deepEqual(desk.lookup(plan.id), prior);
  assert.equal(desk.register({ after: '', limit: 10 }).data.length, 1);
});

test('no return can be recorded before its arrival, and retry afterward is a normal acceptance', t => {
  const desk = fixture(t);
  const packet = encodeSurvey(returned);
  assert.throws(() => desk.intake.accept(packet), /held object/);
  assert.deepEqual(desk.lookup(plan.id).surveys, []);
  assert.equal(acceptArrival(desk).assessment, null);
  const result = desk.intake.accept(packet);
  assert.equal(result.repeated, false);
  assert.equal(result.assessment?.state, 'clear');
  assert.equal(desk.lookup(plan.id).surveys.length, 2);
});

test('arrival verifies measurement range, completeness, source, and calibration time before persisting', t => {
  const desk = fixture(t);
  assert.throws(() => desk.intake.accept(encodeSurvey({
    ...arrival, readings: arrival.readings.slice(1),
  })), /is missing/);
  assert.throws(() => desk.intake.accept(encodeSurvey({
    ...arrival, readings: [{ zone: 'WRONG', metric: 'width', value: 20 }, ...arrival.readings.slice(1)],
  })), /outside the loan plan/);
  assert.throws(() => desk.intake.accept(encodeSurvey({
    ...arrival, readings: [{ ...arrival.readings[0], value: 1001 }, ...arrival.readings.slice(1)],
  })), /calibration range/);
  assert.throws(() => desk.intake.accept(encodeSurvey({ ...arrival, institution: 'OWNER' })), /outside the custody/);
  assert.throws(() => desk.intake.accept(encodeSurvey({ ...arrival, observedAt: 950 })), /does not cover/);
  assert.throws(() => desk.intake.accept(encodeSurvey({ ...arrival, observedAt: 99 })), /predates/);
  assert.throws(() => desk.intake.accept(encodeSurvey({ ...arrival, instrument: 'LOST' })), /no calibration/);
  assert.deepEqual(desk.lookup(plan.id).surveys, []);
  assert.equal(desk.history(plan.id, 0, 50).length, 1);
  assert.equal(acceptArrival(desk).repeated, false);
});

test('valid survey retry is byte exact and never reopens a returned loan', t => {
  const desk = fixture(t);
  const first = acceptArrival(desk);
  const duplicate = acceptArrival(desk);
  assert.deepEqual(duplicate, { ...first, repeated: true });
  assert.throws(() => desk.intake.accept(encodeSurvey({
    ...arrival, readings: [...arrival.readings].reverse(),
  })), /different packet/);
  assert.throws(() => desk.intake.accept(encodeSurvey({ ...arrival, id: 'ARR-2' })), /already been recorded/);
  const end = encodeSurvey(returned);
  assert.equal(desk.intake.accept(end).repeated, false);
  const issued = desk.custody.issue(request);
  assert.equal(issued.repeated, false);
  assert.equal(desk.intake.accept(end).repeated, true);
  assert.deepEqual(desk.intake.packet(returned.id), end);
  assert.equal(desk.lookup(plan.id).loan.status, 'returned');
  assert.equal(desk.history(plan.id, 0, 20).length, 4);
});

test('comparisons use the declared zone and metric, include signed differences, and accept exactly the tolerance', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  const status = desk.intake.accept(encodeSurvey(returned)).assessment;
  assert.ok(status);
  assert.equal(status.arrivalId, arrival.id);
  assert.equal(status.mismatches, 0);
  assert.equal(status.state, 'clear');
  assert.deepEqual(status.comparisons.map(row => [row.zone, row.metric, row.delta, row.requiresReview]),
    [['BASE', 'width', -4, false], ['RIM', 'moisture', 0, false], ['RIM', 'width', 5, false]]);
  assert.deepEqual(desk.lookup(plan.id).assessment, status);
});

test('a bad tail leaves no accepted survey or partial comparisons, then good evidence creates a hold', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  const end = encodeSurvey(heldSurvey());
  assert.throws(() => desk.intake.accept(end.subarray(0, -20)), /length/);
  assert.equal(desk.lookup(plan.id).assessment, null);
  assert.deepEqual(desk.lookup(plan.id).surveys.map(item => item.id), ['ARR-1']);
  assert.throws(() => desk.intake.packet(returned.id), /not found/);
  const accepted = desk.intake.accept(end);
  assert.equal(accepted.assessment?.state, 'hold');
  assert.equal(accepted.assessment?.mismatches, 1);
  assert.deepEqual(accepted.assessment?.comparisons.filter(row => row.requiresReview).map(row => row.zone), ['RIM']);
  assert.throws(() => desk.custody.issue(request), /review blocks/);
  assert.equal(desk.lookup(plan.id).handoff, null);
});

test('newer measurements supersede an earlier review for handoff eligibility', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  desk.intake.accept(encodeSurvey(heldSurvey()));
  desk.conservation.recordClearance(returned.id, clearance);
  const later = { ...heldSurvey(), id: 'RET-2', observedAt: 460 };
  assert.equal(desk.intake.accept(encodeSurvey(later)).assessment?.state, 'hold');
  assert.throws(() => desk.custody.issue(request), /latest return survey/);
  assert.throws(() => desk.custody.issue({ ...request, surveyId: later.id }), /review blocks/);
  assert.equal(desk.conservation.get(returned.id).state, 'reviewed');
  assert.equal(desk.lookup(plan.id).assessment?.surveyId, 'RET-2');
  assert.equal(desk.lookup(plan.id).loan.status, 'held');
});

test('out-of-order or equal return dates cannot supersede existing evidence', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  assert.throws(() => desk.intake.accept(encodeSurvey({ ...returned, observedAt: arrival.observedAt })),
    /follow the arrival/);
  desk.intake.accept(encodeSurvey(returned));
  for (const observedAt of [399, 400]) {
    assert.throws(() => desk.intake.accept(encodeSurvey({ ...returned, id: 'RET-X', observedAt })), /advance/);
  }
  assert.equal(desk.lookup(plan.id).assessment?.surveyId, returned.id);
  assert.equal(desk.history(plan.id, 0, 20).length, 3);
});

test('review requires an eligible reviewer and date, with idempotent matching replays', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  desk.intake.accept(encodeSurvey(heldSurvey()));
  assert.throws(() => desk.conservation.recordClearance(returned.id, {
    ...clearance, institution: 'HOST',
  }), /separate reviewer/);
  assert.throws(() => desk.conservation.recordClearance(returned.id, {
    ...clearance, reviewer: meter.id,
  }), /separate reviewer/);
  assert.throws(() => desk.conservation.recordClearance(returned.id, {
    ...clearance, decidedAt: returned.observedAt - 1,
  }), /eligible time/);
  const result = desk.conservation.recordClearance(returned.id, clearance);
  assert.equal(result.state, 'reviewed');
  assert.deepEqual(desk.conservation.recordClearance(returned.id, clearance), result);
  assert.throws(() => desk.conservation.recordClearance(returned.id, {
    ...clearance, evidence: '不同意见',
  }), /different clearance/);
  assert.equal(desk.history(plan.id, 0, 20).at(-1)?.action, 'clearance-recorded');
});

test('clearance controls the earliest handoff and ownership controls both participants', t => {
  const desk = fixture(t);
  desk.catalogue.registerInstitution({ id: 'OTHER', displayName: '其他机构' });
  acceptArrival(desk);
  desk.intake.accept(encodeSurvey(heldSurvey()));
  desk.conservation.recordClearance(returned.id, clearance);
  assert.throws(() => desk.custody.issue({ ...request, issuedAt: 449 }), /authorized time/);
  assert.throws(() => desk.custody.issue({ ...request, issuedAt: 1001 }), /authorized time/);
  assert.throws(() => desk.custody.issue({ ...request, to: 'OTHER' }), /ownership/);
  assert.throws(() => desk.custody.issue({ ...request, from: 'OTHER' }), /ownership/);
  const bound = verifyReceipt(desk.custody.issue({ ...request, issuedAt: 450 }).receipt, sampleKey);
  assert.equal(bound.clearedBy, clearance.reviewer);
  assert.equal(bound.issuedAt, 450);
  assert.equal(bound.seal, request.seal);
  assert.equal(desk.lookup(plan.id).loan.custodian, plan.owner);
});

test('issued handoff freezes its bytes and a second handoff cannot consume the same object', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  const result = desk.intake.accept(encodeSurvey(returned));
  const issued = desk.custody.issue(request);
  const opened = verifyReceipt(issued.receipt, sampleKey);
  assert.equal(opened.surveyFingerprint, result.survey.fingerprint);
  assert.equal(opened.clearedBy, '');
  assert.equal(opened.entries.length, 3);
  assert.equal(desk.lookup(plan.id).loan.status, 'returned');
  assert.deepEqual(desk.custody.issue(request), { receipt: issued.receipt, repeated: true });
  assert.throws(() => desk.custody.issue({ ...request, seal: 'OTHER' }), /different receipt/);
  assert.throws(() => desk.custody.issue({ ...request, id: 'OTHER' }), /outside the handoff stage/);
  assert.deepEqual(desk.custody.receipt(request.id), issued.receipt);
  assert.deepEqual(desk.history(plan.id, 0, 20).map(event => event.action), [
    'loan-opened', 'arrival-recorded', 'return-measured', 'handoff-issued',
  ]);
});

test('cursor and date filtering preserve stable loan register pages', t => {
  const desk = fixture(t);
  desk.catalogue.addLoan({ ...plan, id: 'DRUM-18', dueAt: 900 });
  desk.catalogue.addLoan({ ...plan, id: 'DRUM-19', dueAt: 1100 });
  acceptArrival(desk);
  const first = desk.register({ after: '', before: 1000, limit: 1 });
  assert.deepEqual(first.data.map(row => row.id), ['DRUM-17']);
  assert.equal(first.next, 'DRUM-17');
  const second = desk.register({ after: first.next ?? '', before: 1000, limit: 1 });
  assert.deepEqual(second.data.map(row => row.id), ['DRUM-18']);
  assert.equal(second.next, null);
  const pending = desk.register({ after: '', stage: 'expected', limit: 10 });
  assert.deepEqual(pending.data.map(row => row.id), ['DRUM-18', 'DRUM-19']);
  const history = desk.history(plan.id, 0, 1);
  assert.equal(history.length, 1);
  assert.equal(desk.history(plan.id, history[0].sequence, 1)[0].action, 'arrival-recorded');
});
