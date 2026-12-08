import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arrival, heldSurvey, returned } from '../examples/scenario.js';
import { decodeSurvey, encodeSurvey } from '../src/protocol/survey.js';
import { decodeEnvelope, DeskFault, digest, encodeEnvelope, MAX_BODY, MAX_PACKET,
  Reader, Writer } from '../src/protocol/format.js';

const valid = encodeSurvey(arrival);
const payload = () => Buffer.from(valid.subarray(0, -32));

function useChecksum(content: Buffer): Buffer {
  return Buffer.concat([content, digest(content)]);
}

test('complete inspection preserves ordered measurements, UTF-8-independent tags and exact time', () => {
  const data = decodeSurvey(valid);
  const { fingerprint, ...survey } = data;
  assert.deepEqual(survey, arrival);
  assert.equal(fingerprint, valid.subarray(-32).toString('hex'));
  assert.notEqual(decodeSurvey(encodeSurvey(returned)).fingerprint, fingerprint);
  assert.equal(decodeSurvey(encodeSurvey({ ...arrival, observedAt: 8_640_000_000_000_000 }))
    .observedAt, 8_640_000_000_000_000);
});

test('all strict prefixes of a valid packet fail with a domain error', () => {
  for (let length = 0; length < valid.length; length += 1) {
    assert.throws(() => decodeSurvey(valid.subarray(0, length)), (error: unknown) =>
      error instanceof DeskFault && error.code === 'invalid');
  }
  assert.equal(decodeSurvey(valid).id, 'ARR-1');
});

test('body tampering, valid trailing bytes and over-budget buffers have different verdicts', () => {
  const damaged = Buffer.from(valid);
  damaged[27] ^= 3;
  assert.throws(() => decodeSurvey(damaged), /checksum/);
  assert.throws(() => decodeSurvey(Buffer.concat([valid, Buffer.of(0)])), /length/);
  assert.throws(() => decodeSurvey(Buffer.alloc(MAX_PACKET + 1)), (error: unknown) =>
    error instanceof DeskFault && error.code === 'too-large');
  assert.equal(decodeSurvey(valid).objectId, 'DRUM-17');
});

test('outer declarations are checked even with a freshly computed synthetic checksum', () => {
  const wrongMagic = payload();
  wrongMagic[0] = 0;
  assert.throws(() => decodeSurvey(useChecksum(wrongMagic)), /identifier/);
  const wrongVersion = payload();
  wrongVersion[4] = 2;
  assert.throws(() => decodeSurvey(useChecksum(wrongVersion)), /version/);
  const wrongType = payload();
  wrongType[5] = 2;
  assert.throws(() => decodeSurvey(useChecksum(wrongType)), /purpose/);
  const reserved = payload();
  reserved[12] = 1;
  assert.throws(() => decodeSurvey(useChecksum(reserved)), /reserved/);
  const count = payload();
  count.writeUInt16LE(0, 6);
  assert.throws(() => decodeSurvey(useChecksum(count)), /number of records/);
});

test('a length inside the body cannot point beyond its own record or consume its sibling', () => {
  const outer = payload();
  outer.writeUInt32LE(MAX_BODY + 1, 16);
  assert.throws(() => decodeSurvey(useChecksum(outer)), /nested record length/);
  const inner = payload();
  inner.writeUInt16LE(39, 21);
  assert.throws(() => decodeSurvey(useChecksum(inner)), /truncated field|UTF-8|identifier/);
  const mismatch = payload();
  mismatch.writeUInt16LE(1, 6);
  assert.throws(() => decodeSurvey(useChecksum(mismatch)), /trailing bytes/);
});

test('UTF-8 is decoded strictly and identifier validation follows decoding', () => {
  const broken = payload();
  broken[23] = 0xff;
  assert.throws(() => decodeSurvey(useChecksum(broken)), /UTF-8/);
  const wrong = payload();
  wrong[23] = 0x2f;
  assert.throws(() => decodeSurvey(useChecksum(wrong)), /valid identifier/);
  assert.throws(() => encodeSurvey({ ...arrival, id: 'not valid' }), /valid identifier/);
  assert.throws(() => encodeSurvey({ ...arrival, observedAt: -1 }), /permitted range/);
});

test('record kind, measure cardinality and the numeric range are enforced by the encoder and decoder', () => {
  const repeat = [...arrival.readings, arrival.readings[0]];
  assert.throws(() => encodeSurvey({ ...arrival, readings: repeat }), /duplicate reading/);
  assert.throws(() => encodeSurvey({ ...arrival, readings: [] }), /a measurement/);
  assert.throws(() => encodeSurvey({
    ...arrival,
    readings: [{ ...arrival.readings[0], value: -1 }],
  }), /permitted range/);
  const badTag = payload();
  badTag[20] = 2;
  assert.throws(() => decodeSurvey(useChecksum(badTag)), /first survey record/);
  const packet = encodeSurvey(heldSurvey());
  assert.equal(decodeSurvey(packet).readings[0].value, 173);
});

test('independent records are returned at the exact byte offsets', () => {
  const records = [Buffer.from('alpha'), Buffer.from('beta')];
  const envelope = encodeEnvelope('survey', records);
  const decoded = decodeEnvelope(envelope, 'survey');
  assert.equal(decoded.records[0].offset, 20);
  assert.equal(decoded.records[1].offset, 29);
  assert.deepEqual(decoded.records[0].take(5), records[0]);
  assert.deepEqual(decoded.records[1].take(4), records[1]);
  decoded.records.forEach(reader => reader.end());
  assert.throws(() => decodeEnvelope(envelope, 'handoff'), /wrong purpose/);
});

test('bounded writer and reader agree on nested text fields and signed values', () => {
  const writer = new Writer();
  writer.string('铜鼓', 'label', 10);
  writer.string('', 'optional', 8, true);
  writer.i32(-300);
  writer.u32(65_536);
  const reader = new Reader(writer.finish(), 20);
  assert.equal(reader.string('label', 10), '铜鼓');
  assert.equal(reader.offset, 28);
  assert.equal(reader.string('optional', 8, true), '');
  assert.equal(reader.i32(), -300);
  assert.equal(reader.u32(), 65_536);
  assert.equal(reader.remaining, 0);
  assert.throws(() => reader.byte(), /truncated/);
});

test('packet construction refuses oversized records and combined envelopes', () => {
  assert.throws(() => encodeEnvelope('survey', []), /number of records/);
  assert.throws(() => encodeEnvelope('survey', [Buffer.alloc(MAX_BODY + 1)]), /record length/);
  const max = Buffer.alloc(MAX_BODY);
  assert.throws(() => encodeEnvelope('survey', [max, max, max, max]), /byte budget/);
  const combined = encodeEnvelope('survey', [max, max, max]);
  const decoded = decodeEnvelope(combined, 'survey');
  assert.deepEqual(decoded.records.map(reader => reader.remaining), [MAX_BODY, MAX_BODY, MAX_BODY]);
});
